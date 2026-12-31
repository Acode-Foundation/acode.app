const { TIER_ORDER } = require('../../shared/sponsorTiers');
const { RECENT_DOWNLOAD_DAYS } = require('../../shared/verification');
const { createRevenue } = require('./revenue');
const hasText = require('./writtenReview');

/**
 * Statistics for the admin tabs, one function per tab. Days are UTC. Dates are stored both as
 * 'YYYY-MM-DD HH:MM:SS' and as ISO strings, so only their first ten characters are compared.
 * Everything is a total, except the names in `recent`. No email address is sent.
 */

const DAY = 86400000;
/** At least this many months in the charts, and at most ten years. */
const MONTHS = [12, 120];
const PAID = 0; // The same state in purchase_order and sponsor.
const EDITORS = { cm: 'CodeMirror', ace: 'Ace', all: 'Both' };
const SIGN_IN = { google: 'Google', email: 'Email', github: 'GitHub', apple: 'Apple' };
const STORES = { web: 'Website', 'com.foxdebug.acode': 'Google Play (paid app)', 'com.foxdebug.acodefree': 'Google Play', 'app.acode': 'App Store' };

/**
 * What a plugin order was worth in INR. Orders in other currencies have it in their Razorpay order.
 * Orders on Google Play start with the price, but the monthly earnings run replaces it with what Google paid out, after
 * its fee. The price is not kept, so they are never presented as an amount before fees.
 */
const ORDER_INR = `CASE WHEN po.provider = 'razorpay' AND UPPER(COALESCE(po.currency, 'INR')) <> 'INR'
  THEN COALESCE(ro.amount_inr, 0) ELSE po.amount END`;
const PAID_ORDERS = `FROM purchase_order po
  LEFT JOIN razorpay_order ro ON ro.razorpay_order_id = po.order_id AND ro.product_type = 'plugin'
  WHERE CAST(po.state AS INTEGER) = ${PAID}`;

const isoDay = (time) => new Date(time).toISOString().slice(0, 10);
const sum = (rows, key) => rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);

/**
 * @param {import('better-sqlite3').Database} db
 * @param {object} options
 * @param {Record<string, { price: number }>} options.tiers Sponsor tiers with their price in INR
 * @param {() => number} [options.now]
 */
function createInsights(db, { tiers, now = Date.now }) {
  const all = (sql, ...values) => db.prepare(sql).all(...values);
  const get = (sql, ...values) => db.prepare(sql).get(...values);
  const daysAgo = (days) => isoDay(now() - days * DAY);

  /** Rows of `table` per day, oldest first. */
  function perDay(table, since = '', condition = '1') {
    return all(
      `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS count FROM ${table} WHERE created_at >= ? AND ${condition} GROUP BY day ORDER BY day`,
      since,
    );
  }

  /** The last `days` days including today, next to the same number of days before them. */
  function compare(rows, days) {
    const start = daysAgo(days - 1);
    const before = daysAgo(days * 2 - 1);
    const total = (from, to) =>
      sum(
        rows.filter(({ day }) => day >= from && day < to),
        'count',
      );
    return { count: total(start, daysAgo(-1)), previous: total(before, start) };
  }

  function lastDays(rows, days) {
    const counts = new Map(rows.map(({ day, count }) => [day, count]));
    return Array.from({ length: days }, (_, index) => daysAgo(days - 1 - index)).map((day) => ({ day, count: counts.get(day) || 0 }));
  }

  /** Revenue per month since the first one, as amounts in INR. */
  function perMonth(sources) {
    const today = new Date(now());
    const current = today.getUTCFullYear() * 12 + today.getUTCMonth();
    const months = Object.values(sources)
      .flat()
      .filter(({ total, month }) => total && /^\d{4}-\d{2}$/.test(month))
      .map(({ month }) => month);
    const [first] = [...months, isoDay(now()).slice(0, 7)].sort();
    const [year, month] = first.split('-').map(Number);
    const length = Math.min(Math.max(MONTHS[0], current - (year * 12 + month - 1) + 1), MONTHS[1]);
    return Array.from({ length }, (_, index) => {
      const name = isoDay(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - length + 1 + index, 1)).slice(0, 7);
      const amounts = Object.entries(sources).map(([source, rows]) => [source, rows.find((row) => row.month === name)?.total || 0]);
      return { month: name, ...Object.fromEntries(amounts) };
    });
  }

  /** New accounts for each day since the first one, today last. The charts group them into weeks, months or years. */
  function growth(rows) {
    const dated = rows.filter(({ day }) => /^\d{4}-\d{2}-\d{2}$/.test(day) && day <= daysAgo(0));
    const start = dated[0]?.day < daysAgo(29) ? dated[0].day : daysAgo(29);
    const counts = new Array(Math.round((Date.parse(daysAgo(0)) - Date.parse(start)) / DAY) + 1).fill(0);
    for (const { day, count } of dated) counts[Math.round((Date.parse(day) - Date.parse(start)) / DAY)] = count;
    // Accounts without a usable date are part of the total from the start.
    return { start, before: sum(rows, 'count') - sum(dated, 'count'), counts };
  }

  function userTotals(rows = perDay('user')) {
    return {
      total: sum(rows, 'count'),
      today: compare(rows, 1).count,
      week: compare(rows, 7),
      month: compare(rows, 30),
      growth: growth(rows),
    };
  }

  function users() {
    const flags = get(`SELECT SUM(COALESCE(verified, 0) = 1) AS verified, SUM(COALESCE(acode_pro, 0) = 1) AS pro FROM user`);
    const signIn = all(`SELECT COALESCE(primary_auth, 'email') AS method, COUNT(*) AS count FROM user
      WHERE COALESCE(role, 'user') <> 'deleted' GROUP BY method ORDER BY count DESC`);
    return {
      ...userTotals(),
      verified: flags.verified || 0,
      pro: flags.pro || 0,
      developers: get('SELECT COUNT(DISTINCT user_id) AS count FROM plugin WHERE status <> 3').count,
      signedIn: get('SELECT COUNT(DISTINCT user_id) AS count FROM login WHERE created_at >= ?', daysAgo(29)).count,
      signIn: signIn.map(({ method, count }) => ({ name: SIGN_IN[method] || method, count })),
    };
  }

  /** What a sponsor paid. In-app purchases are stored without an amount, so the price of their tier is used. */
  function sponsorAmount({ amount, tier }) {
    if (Number(amount) > 0) return { amount: Number(amount), estimated: false };
    return { amount: tiers[tier]?.price || 0, estimated: true };
  }

  /** The words the sponsor list uses. */
  function sponsorState({ status, expires_at: expiresAt }) {
    if (Number(status) === 1) return 'canceled';
    if (Number(status) !== PAID || !expiresAt) return 'pending';
    return parseDate(expiresAt) > now() ? 'active' : 'expired';
  }

  function sponsors() {
    const rows = all(`SELECT id, name, email, tier, amount, status, package_name, public, created_at, expires_at FROM sponsor
       -- Free purchases of testers.
       WHERE COALESCE(order_id, '') NOT LIKE 'appstore:Sandbox:%'`).map((row) => ({
      ...row,
      ...sponsorAmount(row),
      state: sponsorState(row),
      month: String(row.created_at).slice(0, 7),
      day: String(row.created_at).slice(0, 10),
    }));
    const paid = rows.filter(({ status }) => Number(status) === PAID);
    const active = rows.filter(({ state }) => state === 'active');
    const soon = active.filter((row) => parseDate(row.expires_at) < now() + 7 * DAY);
    const group = (key, value) => paid.filter((row) => row[key] === value);
    const summarize = (name, items) => ({ name, count: items.length, amount: sum(items, 'amount') });
    const months = [...new Set(paid.map(({ month }) => month))].map((month) => ({ month, total: sum(group('month', month), 'amount') }));
    const people = new Map();
    for (const { id, email } of paid) {
      // Sponsors in the app don't have to give one.
      const key = email?.trim().toLowerCase() || `sponsor:${id}`;
      people.set(key, (people.get(key) || 0) + 1);
    }
    const recent = paid.filter(({ day }) => day >= daysAgo(29));
    const before = paid.filter(({ day }) => day < daysAgo(29) && day >= daysAgo(59));
    return {
      active: active.length,
      hidden: active.filter((row) => !row.public).length,
      expiring: soon.length,
      expired: rows.filter(({ state }) => state === 'expired').length,
      pending: rows.filter(({ state }) => state === 'pending').length,
      canceled: rows.filter(({ state }) => state === 'canceled').length,
      total: paid.length,
      people: people.size,
      returning: [...people.values()].filter((count) => count > 1).length,
      revenue: sum(paid, 'amount'),
      estimated: sum(
        paid.filter((row) => row.estimated),
        'amount',
      ),
      estimatedCount: paid.filter((row) => row.estimated).length,
      month: { count: sum(recent, 'amount'), previous: sum(before, 'amount') },
      monthly: perMonth({ sponsors: months }),
      tiers: TIER_ORDER.map((tier) => summarize(tier, group('tier', tier))),
      stores: [...new Set(paid.map((row) => row.package_name))]
        .map((store) => summarize(STORES[store] || store || 'Unknown', group('package_name', store)))
        .sort((a, b) => b.amount - a.amount),
    };
  }

  /** Paid orders only: a refund empties the amount of a plugin order and changes the status of the others. */
  function revenue() {
    const orders = (condition) =>
      all(
        `SELECT substr(po.created_at, 1, 7) AS month, SUM(${ORDER_INR}) AS total, COUNT(*) AS count ${PAID_ORDERS} AND ${condition} GROUP BY month`,
      );
    const plugins = orders("po.provider = 'razorpay'");
    const googlePlay = orders("COALESCE(po.provider, '') <> 'razorpay'");
    const pro = all(`SELECT substr(created_at, 1, 7) AS month, SUM(amount_inr) AS total, COUNT(*) AS count FROM razorpay_order
      WHERE product_type = 'acode_pro' AND status = 'paid' GROUP BY month`);
    const sponsorMonths = sponsors().monthly.map(({ month, sponsors: total }) => ({ month, total }));
    return {
      monthly: perMonth({ plugins, googlePlay, pro, sponsors: sponsorMonths }),
      plugins: sum(plugins, 'total'),
      googlePlay: sum(googlePlay, 'total'),
      orders: sum(plugins, 'count') + sum(googlePlay, 'count'),
      pro: sum(pro, 'total'),
      proOrders: sum(pro, 'count'),
    };
  }

  function plugins() {
    const status = Object.fromEntries(all('SELECT status, COUNT(*) AS count FROM plugin GROUP BY status').map((row) => [row.status, row.count]));
    const live = get(
      `SELECT SUM(IFNULL(price, 0) > 0) AS paid, SUM(IFNULL(price, 0) = 0) AS free, SUM(featured = 1) AS featured,
        SUM(COALESCE(package_updated_at, created_at) >= ?) AS updated, SUM(COALESCE(package_updated_at, created_at) < ?) AS stale
       FROM plugin WHERE status = 1`,
      daysAgo(29),
      daysAgo(365),
    );
    const downloads = perDay('download', daysAgo(RECENT_DOWNLOAD_DAYS - 1));
    // Most votes come without a text, and only those with one are reviews.
    const written = hasText('comment');
    const reviews = get(`SELECT SUM(${written}) AS total, SUM(vote > 0) AS up, SUM(vote < 0) AS down FROM comment`);
    const names = 'SELECT p.id, p.name, p.status';
    return {
      status: { pending: status[0] || 0, approved: status[1] || 0, rejected: status[2] || 0, deleted: status[3] || 0 },
      paid: live.paid || 0,
      free: live.free || 0,
      featured: live.featured || 0,
      updated: live.updated || 0,
      stale: live.stale || 0,
      added: compare(perDay('plugin', daysAgo(59)), 30),
      downloads: {
        total: get('SELECT COALESCE(SUM(CAST(downloads AS INTEGER)), 0) AS total FROM plugin').total,
        today: compare(downloads, 1).count,
        month: compare(downloads, 30),
        // Older downloads are deleted.
        daily: lastDays(downloads, RECENT_DOWNLOAD_DAYS),
      },
      reviews: { total: reviews.total || 0, month: compare(perDay('comment', daysAgo(59), written), 30) },
      votes: { up: reviews.up || 0, down: reviews.down || 0 },
      editors: all('SELECT supported_editor AS editor, COUNT(*) AS count FROM plugin WHERE status = 1 GROUP BY editor ORDER BY count DESC').map(
        ({ editor, count }) => ({ name: EDITORS[editor] || editor, count }),
      ),
      trending: all(
        `${names}, d.count FROM (SELECT plugin_id, COUNT(*) AS count FROM download WHERE created_at >= ? GROUP BY plugin_id) d
         JOIN plugin p ON p.id = d.plugin_id ORDER BY d.count DESC, p.name LIMIT 8`,
        daysAgo(29),
      ),
      mostDownloaded: all(`${names}, CAST(p.downloads AS INTEGER) AS count FROM plugin p WHERE p.status = 1 ORDER BY count DESC, p.name LIMIT 8`),
      bestSelling: all(
        `${names}, s.amount, s.count FROM (SELECT po.plugin_id, SUM(${ORDER_INR}) AS amount, COUNT(*) AS count ${PAID_ORDERS} GROUP BY po.plugin_id) s
         JOIN plugin p ON p.id = s.plugin_id WHERE s.amount > 0 ORDER BY s.amount DESC, p.name LIMIT 8`,
      ),
    };
  }

  /** What each developer is owed. Corrections can be negative, so months are added up first, like for a payout. */
  function unpaidBalances() {
    return all(
      'SELECT ROUND(SUM(amount), 2) AS amount FROM user_earnings WHERE payment_id IS NULL GROUP BY user_id HAVING ROUND(SUM(amount), 2) > 0',
    );
  }

  const waiting = (balances) => ({ developers: balances.length, amount: sum(balances, 'amount') });

  function payments() {
    const byStatus = (status) => get('SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS amount FROM payment WHERE status = ?', status);
    const paid = all('SELECT substr(created_at, 1, 7) AS month, SUM(amount) AS total FROM payment WHERE status = 1 GROUP BY month');
    const year = isoDay(now()).slice(0, 4);
    return {
      paid: byStatus(1),
      initiated: byStatus(2),
      none: byStatus(0),
      developers: get('SELECT COUNT(DISTINCT user_id) AS count FROM payment WHERE status = 1').count,
      year: sum(
        paid.filter(({ month }) => month.startsWith(year)),
        'total',
      ),
      unpaid: waiting(unpaidBalances()),
      monthly: perMonth({ payments: paid }),
    };
  }

  /** Balances that reach the minimum payout, and accounts that are paid by PayPal. */
  function payouts(threshold) {
    const balances = unpaidBalances();
    const due = balances.filter(({ amount }) => amount >= Number(threshold));
    return {
      waiting: waiting(balances),
      due: waiting(due),
      paypal: get(`SELECT COUNT(DISTINCT user_id) AS count FROM payment_method WHERE is_default = 1 AND is_deleted = 0 AND paypal_email <> ''`).count,
    };
  }

  /** The latest events for the dashboard. */
  function recent() {
    return {
      users: all(
        `SELECT id, name, primary_auth AS method, replace(substr(created_at, 1, 19), 'T', ' ') AS createdAt FROM user
         WHERE COALESCE(role, 'user') <> 'deleted' ORDER BY created_at DESC, id DESC LIMIT 6`,
      ).map((row) => ({
        ...row,
        method: SIGN_IN[row.method] || SIGN_IN.email,
      })),
      orders: all(
        `SELECT p.id, p.name, ${ORDER_INR} AS amount, po.provider, replace(substr(po.created_at, 1, 19), 'T', ' ') AS createdAt FROM purchase_order po
         LEFT JOIN razorpay_order ro ON ro.razorpay_order_id = po.order_id AND ro.product_type = 'plugin'
         JOIN plugin p ON p.id = po.plugin_id WHERE CAST(po.state AS INTEGER) = ${PAID} ORDER BY po.created_at DESC, po.id DESC LIMIT 6`,
      ),
      reviews: all(
        `SELECT p.id, p.name, c.comment, c.vote, u.name AS author, replace(substr(c.created_at, 1, 19), 'T', ' ') AS createdAt FROM comment c
         JOIN plugin p ON p.id = c.plugin_id JOIN user u ON u.id = c.user_id WHERE ${hasText('c.comment')} ORDER BY c.created_at DESC, c.id DESC LIMIT 5`,
      ).map((row) => ({ ...row, comment: row.comment.slice(0, 160) })),
    };
  }

  /** From all stores, unlike `revenue`, which only has what is stored with the orders. */
  const income = createRevenue(db, { sponsorAmount, now });

  function dashboard() {
    return {
      users: users(),
      plugins: plugins(),
      sponsors: sponsors(),
      payments: payments(),
      revenue: { ...revenue(), monthly: income.monthly() },
      recent: recent(),
    };
  }

  /** Accounts with Pro, by how they got it. Older payments on the website have a date but no token. */
  function proUsers() {
    const linked = `EXISTS (SELECT 1 FROM pro_link_request r WHERE r.user_id = u.id AND r.status = 'approved' AND r.store = ?)`;
    const { total, website, google, apple } = get(
      `SELECT COUNT(*) AS total, SUM(COALESCE(NULLIF(u.pro_purchase_token, ''), u.pro_purchased_at) IS NOT NULL) AS website, SUM(${linked}) AS google, SUM(${linked}) AS apple
       FROM user u WHERE u.acode_pro = 1 AND COALESCE(u.role, 'user') <> 'deleted'`,
      'google_play',
      'app_store',
    );
    return { total, website: website || 0, google: google || 0, apple: apple || 0 };
  }

  return { overview: income.overview, proUsers, users, sponsors, plugins, payments, payouts, revenue, dashboard, sponsorAmount, sponsorState };
}

/** SQLite's own timestamps are UTC, but don't say so. */
function parseDate(value) {
  const text = String(value);
  return Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}${text.length > 10 ? 'Z' : ''}`);
}

module.exports = { createInsights };
