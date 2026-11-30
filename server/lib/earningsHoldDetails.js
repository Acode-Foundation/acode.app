const Entity = require('../entities/entity');
const Payment = require('../entities/payment');
const Plugin = require('../entities/plugin');
const PurchaseOrder = require('../entities/purchaseOrder');
const User = require('../entities/user');
const UserEarnings = require('../entities/userEarnings');
const downloadHistory = require('./downloadHistory');

const GOOGLE_REVIEW = 'GOOGLE_PURCHASE_REVIEW_REQUIRED';

const ORDER_STATE = {
  [PurchaseOrder.STATE_PURCHASED]: 'purchased',
  [PurchaseOrder.STATE_CANCELED]: 'canceled',
  [PurchaseOrder.STATE_PENDING]: 'pending',
};

const PAYOUT_STATUS = {
  [Payment.STATUS_NONE]: 'none',
  [Payment.STATUS_PAID]: 'paid',
  [Payment.STATUS_INITIATED]: 'initiated',
};

/**
 * Adds what an admin needs to decide whether a hold can be cleared. The snapshot is left untouched,
 * because clearing compares it with the stored markers.
 * @param {Array<{userId: number, year: number, month: number}>} holds
 */
module.exports = async function earningsHoldDetails(holds) {
  const userIds = [...new Set(holds.map((hold) => hold.userId))];
  if (!userIds.length) return [];

  const ids = JSON.stringify(userIds);
  const users = await Entity.execSql('SELECT id, name, email FROM user WHERE id IN (SELECT value FROM json_each(?))', [ids], User);
  const earnings = await Entity.execSql(
    `SELECT e.user_id, e.year, e.month, e.amount, e.payment_id, p.status
     FROM user_earnings e
     LEFT JOIN payment p ON p.id = e.payment_id
     WHERE e.user_id IN (SELECT value FROM json_each(?))
     ORDER BY e.id`,
    [ids],
    UserEarnings,
  );
  const usersById = new Map(users.map((row) => [row.id, row]));
  const earningsByUser = groupBy(earnings, (row) => row.user_id);

  const pluginIds = [...new Set(holds.flatMap((hold) => (hold.orders || []).map((order) => order.pluginId)).filter((id) => id != null))];
  const plugins = pluginIds.length
    ? await Entity.execSql('SELECT id, name FROM plugin WHERE id IN (SELECT value FROM json_each(?))', [JSON.stringify(pluginIds)], Plugin)
    : [];
  const pluginNames = new Map(plugins.map((row) => [String(row.id), row.name]));

  const orderIds = [...new Set(holds.flatMap((hold) => (hold.orders || []).map((order) => order.id)))];
  const sales = orderIds.length
    ? await Entity.execSql(
        'SELECT id, amount, currency, state, created_at FROM purchase_order WHERE id IN (SELECT value FROM json_each(?))',
        [JSON.stringify(orderIds)],
        PurchaseOrder,
      )
    : [];
  const salesById = new Map(sales.map((row) => [row.id, row]));

  // A Google review saved without its order can only be narrowed to one sale of the developer's paid plugins.
  // Current prices are only a guide: a price may have changed since the sale.
  const unknownOrder = (hold) => hold.codes?.includes(GOOGLE_REVIEW) && !(hold.orders || []).some((order) => order.code === GOOGLE_REVIEW);
  const sellers = [...new Set(holds.filter(unknownOrder).map((hold) => hold.userId))];
  const paidPlugins = sellers.length
    ? await Entity.execSql(
        'SELECT id, name, price, user_id FROM plugin WHERE user_id IN (SELECT value FROM json_each(?)) AND price > 0 ORDER BY price DESC, name',
        [JSON.stringify(sellers)],
        Plugin,
      )
    : [];
  const paidPluginsByUser = groupBy(paidPlugins, (row) => row.user_id);

  // Every hold of one developer has the same balance.
  const unpaidByUser = new Map(
    userIds.map((userId) => {
      const unpaid = (earningsByUser.get(userId) || []).filter((row) => row.payment_id == null);
      return [userId, Math.round(unpaid.reduce((sum, row) => sum + Number(row.amount), 0) * 100) / 100];
    }),
  );

  return holds.map((hold) => {
    const user = usersById.get(hold.userId);
    const rows = earningsByUser.get(hold.userId) || [];
    return {
      ...hold,
      orders: (hold.orders || []).map((order) => {
        const sale = salesById.get(order.id);
        const amount = Number(sale?.amount);
        return {
          ...order,
          pluginName: pluginNames.get(String(order.pluginId)) ?? null,
          // The estimate until Google's report replaces it with the payout after Google's fee.
          // A zero amount is a refunded or not yet priced order, not an amount to show.
          amount: amount > 0 ? amount : null,
          currency: amount > 0 ? sale.currency || 'INR' : null,
          completedAt: completedAt(order, sale),
          state: orderState(sale),
        };
      }),
      ...(unknownOrder(hold) && {
        paidPlugins: (paidPluginsByUser.get(hold.userId) || []).map(({ id, name, price }) => ({ id: String(id), name, price: Number(price) })),
      }),
      user: user ? { name: user.name, email: user.email } : null,
      // Empty when the month was never saved. Databases from before migration 020 may have saved it more than once.
      saved: rows
        .filter((row) => Number(row.year) === hold.year && Number(row.month) === hold.month)
        .map((row) => ({
          amount: row.amount,
          payout: row.payment_id == null ? null : { id: row.payment_id, status: PAYOUT_STATUS[row.status] ?? 'unknown' },
        })),
      // Without its downloads the month can no longer be recalculated.
      ...downloadState(hold),
      unpaidBalance: unpaidByUser.get(hold.userId),
    };
  });
};

/**
 * Completing a pending order overwrites its created_at, so a purchased order whose date differs from the one
 * saved with the hold shows when it completed: the month it now counts in.
 */
function completedAt(order, sale) {
  if (orderState(sale) !== 'purchased') return null;
  const now = toTime(sale.created_at);
  // Without the date saved with the hold, a move cannot be told apart from an unchanged order.
  const before = toTime(order.createdAt);
  if (now === null || before === null) return null;
  // Compare instants, not text: hand-edited or legacy rows may use ISO or fractional seconds.
  return now === before ? null : sale.created_at;
}

function orderState(sale) {
  if (!sale) return 'missing';
  // Number(null) and Number(' ') are 0, the purchased state, so an empty state must not reach the lookup.
  // A hand-edited row may hold text; only a whole number is a state.
  const state = typeof sale.state === 'string' ? sale.state.trim() : sale.state;
  if (state == null || state === '' || !Number.isInteger(Number(state))) return 'unknown';
  return ORDER_STATE[Number(state)] ?? 'unknown';
}

/** UTC milliseconds of a stored timestamp, to the second, or null. */
function toTime(value) {
  if (typeof value !== 'string' || !value) return null;
  const iso = value.trim().replace(' ', 'T');
  const time = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(time) ? null : Math.floor(time / 1000) * 1000;
}

function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

function downloadState({ userId, year, month }) {
  try {
    return { hasDownloads: downloadHistory.isComplete(year, month) || downloadHistory.keptEarnings(userId, year, month) !== null };
  } catch (error) {
    // One damaged amount must not hide the holds of everyone.
    if (error.code !== 'INVALID_KEPT_DOWNLOADS') throw error;
    return { hasDownloads: false, damagedDownloads: error.key };
  }
}
