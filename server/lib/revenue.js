const { APPLE, GOOGLE, NEXT_LOAD, addMonths, isNewMonth, monthOf } = require('./storeSales');
const rates = require('./revenueRates');

/**
 * What Acode earns and what is left of it, from all stores and the website, for the admin panel. Days are UTC and amounts INR.
 * Sales in the stores are from `store_sales_day` (storeSales.js). For months that are not in it, the plugin orders and
 * sponsorships that the app registered are used, and Pro is missing.
 *
 * Revenue is what customers paid, after refunds. Profit is what is left after the fees of the stores and Razorpay and the shares
 * of developers. Running costs, such as servers, are not known here.
 */
const DAY = 86_400_000;
const PERIODS = [1, 7, 30, 365];
const PAID = 0; // The same state in purchase_order and sponsor.
const CANCELED = 1;
/** `product_type` of orders on the website. */
const WEBSITE_PRODUCTS = { plugin: 'plugins', acode_pro: 'pro', sponsor: 'sponsors' };
const PRODUCTS = {
  plugins: ['play', 'website'],
  pro: ['play', 'apple', 'website'],
  sponsors: ['play', 'apple', 'website'],
  other: ['play'],
};
const LEDGER_PRODUCTS = { plugin: 'plugins', pro: 'pro', sponsor: 'sponsors', other: 'other' };
const LEDGER_STORES = { [GOOGLE]: 'play', [APPLE]: 'apple' };
const AMOUNTS = ['revenue', 'fees', 'developers', 'orders', 'refunds'];

const isoDay = (time) => new Date(time).toISOString().slice(0, 10);
const round = (amount) => Math.round(amount * 100) / 100 || 0;
const daysInMonth = (month) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate();
/**
 * The month in which Google counts a sale: in the first hours of a month in UTC it is still the last one.
 * @param {string} hour 'YYYY-MM-DD HH'
 */
function googleMonth(hour) {
  const time = hour.slice(8, 10) === '01' ? Date.parse(`${hour.slice(0, 10)}T${hour.slice(11) || '12'}:00:00Z`) : Number.NaN;
  return Number.isNaN(time) ? hour.slice(0, 7) : monthOf(time);
}
const razorpayFee = (currency) => ((currency || 'INR').toUpperCase() === 'INR' ? rates.RAZORPAY_FEE : rates.RAZORPAY_FOREIGN_FEE);

/**
 * @param {import('better-sqlite3').Database} db
 * @param {object} options
 * @param {(sponsor: { amount: number, tier: string }) => { amount: number }} options.sponsorAmount
 * @param {() => number} [options.now]
 */
function createRevenue(db, { sponsorAmount, now = Date.now }) {
  const all = (sql, ...values) => db.prepare(sql).all(...values);

  /** Everything per day, product and store, since the first sale. */
  function load() {
    const days = new Map();
    const today = isoDay(now());
    const add = (day, product, store, amounts) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > today) return;
      if (!days.has(day)) days.set(day, { downloads: 0, sources: new Map() });
      const { sources } = days.get(day);
      const key = `${product}.${store}`;
      if (!sources.has(key)) sources.set(key, { revenue: 0, fees: 0, developers: 0, orders: 0, refunds: 0 });
      const source = sources.get(key);
      for (const [name, amount] of Object.entries(amounts)) source[name] += amount;
    };

    const periods = all('SELECT store, period, source, synced_at AS syncedAt FROM store_sales_period ORDER BY period');
    const google = periods.filter(({ store }) => store === GOOGLE);
    const reported = googleReports(google);
    // What developers got for a finished month, with their share of the downloads, which are deleted after a while.
    const paid = new Map(
      all('SELECT year, month, SUM(amount) AS amount FROM user_earnings GROUP BY year, month').map(({ year, month, amount }) => [
        `${year}-${String(month + 1).padStart(2, '0')}`,
        amount,
      ]),
    );

    for (const row of all('SELECT * FROM store_sales_day')) {
      const { product, revenue, fee, orders, refunds } = row;
      const developers = product === 'plugin' ? (revenue - fee) * rates.DEVELOPER_GOOGLE : 0;
      add(row.day, LEDGER_PRODUCTS[product], LEDGER_STORES[row.store], { revenue, fees: fee, developers, orders, refunds });
    }
    const unknown = loadPluginOrders(add, reported, paid);
    for (const { day, currency, revenue, orders } of all(
      // An order keeps the date of the first try, which can be weeks before the payment. The account has the right one.
      `SELECT substr(COALESCE(u.pro_purchased_at, ro.paid_at, ro.created_at), 1, 10) AS day, ro.currency, SUM(ro.amount_inr) AS revenue, COUNT(*) AS orders
       FROM razorpay_order ro LEFT JOIN user u ON u.id = ro.user_id AND (u.pro_purchase_token = ro.razorpay_payment_id
         -- A deleted account has only the date left, and so have some from older versions.
         OR (u.pro_purchase_token IS NULL AND u.pro_purchased_at >= ro.created_at))
       WHERE ro.product_type = 'acode_pro' AND ro.status = 'paid' GROUP BY day, ro.currency`,
    )) {
      add(day, 'pro', 'website', { revenue, fees: revenue * razorpayFee(currency), orders });
    }
    loadSponsors(add, reported);
    // As in the reports of the stores, a refunded sale still counts on its own day, and its refund on the day of the refund,
    // after which an order is not changed. Older orders have no `paid_at`, and cancelled purchases are deleted after a while.
    for (const { sold, refunded, product, orders } of all(
      `SELECT substr(COALESCE(ro.paid_at, po.created_at, ro.created_at), 1, 10) AS sold, substr(ro.updated_at, 1, 10) AS refunded,
         ro.product_type AS product, COUNT(*) AS orders
       FROM razorpay_order ro LEFT JOIN purchase_order po ON po.order_id = ro.razorpay_order_id
       WHERE ro.status = 'refunded' GROUP BY sold, refunded, product`,
    )) {
      add(sold, WEBSITE_PRODUCTS[product], 'website', { orders });
      add(refunded, WEBSITE_PRODUCTS[product], 'website', { refunds: orders });
    }
    loadEarnings(days, paid);
    return { days, periods, unknown };
  }

  /**
   * Whether the reports of Google have the sales of an hour, or the orders of the app are needed. The last hours of a month
   * in Pacific time are in the sales report of the next one, which comes later, but in its own earnings report.
   * @param {{ period: string, source: string }[]} periods
   * @returns {(hour: string) => boolean}
   */
  function googleReports(periods) {
    const sources = new Map(periods.map(({ period, source }) => [period, source]));
    const late = new Set(
      all('SELECT DISTINCT period FROM store_sales_day WHERE store = ? AND substr(day, 1, 7) > period', GOOGLE).map(({ period }) => period),
    );
    return (hour) => {
      const month = googleMonth(hour);
      if (!sources.has(month)) return false;
      const file = hour.slice(0, 7);
      return file === month || sources.get(month) === 'earnings' || sources.has(file) || late.has(month);
    };
  }

  /** @returns {{ day: string, count: number }[]} Orders in another currency whose amount in INR is not known */
  function loadPluginOrders(add, reported, paid) {
    const unknown = [];
    const orders =
      all(`SELECT substr(po.created_at, 1, 13) AS hour, po.provider = 'razorpay' AS website, UPPER(COALESCE(po.currency, 'INR')) AS currency,
        COUNT(*) AS orders, SUM(CASE WHEN UPPER(COALESCE(po.currency, 'INR')) = 'INR' OR COALESCE(po.provider, '') <> 'razorpay' THEN po.amount ELSE ro.amount_inr END) AS amount,
        SUM(po.provider = 'razorpay' AND UPPER(COALESCE(po.currency, 'INR')) <> 'INR' AND ro.amount_inr IS NULL) AS unknown
      FROM purchase_order po LEFT JOIN razorpay_order ro ON ro.razorpay_order_id = po.order_id AND ro.product_type = 'plugin'
      WHERE CAST(po.state AS INTEGER) = ${PAID} GROUP BY hour, website, UPPER(COALESCE(po.currency, 'INR'))`);
    for (const { hour, website, currency, orders: count, amount, unknown: missing } of orders) {
      const day = hour?.slice(0, 10);
      const total = amount || 0;
      if (website) {
        if (missing) unknown.push({ day, count: missing });
        add(day, 'plugins', 'website', {
          revenue: total,
          fees: total * razorpayFee(currency),
          developers: total * rates.DEVELOPER_WEBSITE,
          orders: count,
        });
        continue;
      }
      if (!hour || reported(hour)) continue;
      // The earnings run replaces the price of an order with what Google paid out.
      const revenue = paid.has(day.slice(0, 7)) ? total / (1 - rates.GOOGLE_FEE) : total;
      const fees = revenue * rates.GOOGLE_FEE;
      add(day, 'plugins', 'play', { revenue, fees, developers: (revenue - fees) * rates.DEVELOPER_GOOGLE, orders: count });
    }
    return unknown;
  }

  function loadSponsors(add, reported) {
    // Purchases of testers are free.
    const rows =
      all(`SELECT substr(s.created_at, 1, 10) AS day, substr(s.created_at, 1, 13) AS hour, s.amount, s.tier, s.status, s.package_name AS app, ro.currency, ro.status AS orderStatus FROM sponsor s
      LEFT JOIN razorpay_order ro ON ro.razorpay_order_id = s.order_id AND ro.product_type = 'sponsor'
      WHERE s.status IN (${PAID}, ${CANCELED}) AND COALESCE(s.order_id, '') NOT LIKE 'appstore:Sandbox:%'`);
    for (const row of rows) {
      const refunded = Number(row.status) === CANCELED || row.orderStatus === 'refunded';
      const revenue = refunded ? 0 : sponsorAmount(row).amount;
      const refunds = refunded ? 1 : 0;
      if (row.app === 'app.acode') add(row.day, 'sponsors', 'apple', { revenue, fees: revenue * rates.APPLE_FEE, orders: 1, refunds });
      else if (row.app === 'web' || !row.app) {
        // Refunded orders of the website are counted above.
        if (!refunded) add(row.day, 'sponsors', 'website', { revenue, fees: revenue * razorpayFee(row.currency), orders: 1 });
      } else if (row.hour && !reported(row.hour)) add(row.day, 'sponsors', 'play', { revenue, fees: revenue * rates.GOOGLE_FEE, orders: 1, refunds });
    }
    // An admin deleted the sponsor, but the payment was not refunded.
    for (const {
      day,
      currency,
      revenue,
      orders,
    } of all(`SELECT substr(created_at, 1, 10) AS day, currency, SUM(amount_inr) AS revenue, COUNT(*) AS orders
      FROM razorpay_order WHERE product_type = 'sponsor' AND status = 'paid' AND razorpay_order_id NOT IN (SELECT order_id FROM sponsor)
      GROUP BY day, currency`)) {
      add(day, 'sponsors', 'website', { revenue, fees: revenue * razorpayFee(currency), orders });
    }
  }

  /**
   * Finished months count with what developers were credited: the part that is not from sales is for downloads. It can also be
   * less than their share, since sales that the app never registered are not credited. While earnings of a month are on
   * hold or still being calculated, their share is the better number, because the credited amount is not complete yet.
   */
  function loadEarnings(days, paid) {
    const held = new Set(
      [
        ...all("SELECT key FROM app_config WHERE key GLOB 'earnings-hold:*'").map(({ key }) => key.split(':').slice(2)),
        // Also a run that was interrupted, until its developers are held.
        ...all("SELECT detail FROM active_run WHERE name = 'earnings' AND detail IS NOT NULL").map(({ detail }) => detail.split(':')),
      ].map(([year, month]) => `${year}-${String(Number(month) + 1).padStart(2, '0')}`),
    );
    const shares = new Map();
    for (const [day, { sources }] of days) {
      const month = day.slice(0, 7);
      for (const { developers } of sources.values()) shares.set(month, (shares.get(month) || 0) + developers);
    }
    const set = (day, amount) => {
      if (!days.has(day)) days.set(day, { downloads: 0, sources: new Map() });
      days.get(day).downloads = amount;
    };
    const counted = countDownloads((month) => !paid.has(month) || held.has(month));
    const lowered = new Map();
    for (const [month, amount] of paid) {
      const share = shares.get(month) || 0;
      if (share > amount && !held.has(month)) lowered.set(month, Math.max(0, amount) / share);
      const rest = Math.max(0, amount - share);
      const known = [...(counted.get(month)?.values() || [])].reduce((total, downloads) => total + downloads, 0);
      // While it is on hold, what was credited is only a part of it.
      if (known > rest) continue;
      counted.delete(month);
      const length = daysInMonth(month);
      for (let day = 1; day <= length; day++) set(`${month}-${String(day).padStart(2, '0')}`, rest / length);
    }
    for (const [day, { sources }] of days) {
      const factor = lowered.get(day.slice(0, 7));
      if (factor !== undefined) for (const source of sources.values()) source.developers *= factor;
    }
    for (const amounts of counted.values()) for (const [day, amount] of amounts) set(day, amount);
  }

  /**
   * What the downloads of some months are worth, as far as they are still kept.
   * @param {(month: string) => boolean} isNeeded
   * @returns {Map<string, Map<string, number>>} The amounts per day of each month
   */
  function countDownloads(isNeeded) {
    const amounts = new Map();
    const oldest = isoDay(now() - 92 * DAY);
    const time = new Date(now());
    let first;
    for (let count = 0; count < 5; count++) {
      const month = isoDay(Date.UTC(time.getUTCFullYear(), time.getUTCMonth() - count, 1)).slice(0, 7);
      if (month < oldest.slice(0, 7)) break;
      if (isNeeded(month)) first = month;
    }
    if (!first) return amounts;
    for (const { day, count } of all(
      `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS count FROM download
       WHERE package_name = 'com.foxdebug.acodefree' AND created_at >= ? GROUP BY day`,
      [oldest, `${first}-01`].sort().at(-1),
    )) {
      const month = day.slice(0, 7);
      if (!isNeeded(month)) continue;
      if (!amounts.has(month)) amounts.set(month, new Map());
      amounts.get(month).set(day, count * rates.DEVELOPER_DOWNLOAD);
    }
    return amounts;
  }

  /** @returns {object} The totals of some days, and of each source */
  function summarize(entries) {
    const sources = new Map();
    let downloads = 0;
    for (const entry of entries) {
      downloads += entry.downloads;
      for (const [key, amounts] of entry.sources) {
        if (!sources.has(key)) sources.set(key, Object.fromEntries(AMOUNTS.map((name) => [name, 0])));
        for (const name of AMOUNTS) sources.get(key)[name] += amounts[name];
      }
    }
    const total = Object.fromEntries(AMOUNTS.map((name) => [name, [...sources.values()].reduce((sum, source) => sum + source[name], 0)]));
    const products = {};
    for (const [product, stores] of Object.entries(PRODUCTS)) {
      products[product] = stores.map((store) => {
        const amounts = sources.get(`${product}.${store}`) || Object.fromEntries(AMOUNTS.map((name) => [name, 0]));
        return { store, ...rounded(amounts), profit: round(amounts.revenue - amounts.fees - amounts.developers) };
      });
    }
    return {
      ...rounded(total),
      downloads: round(downloads),
      profit: round(total.revenue - total.fees - total.developers - downloads),
      products,
    };
  }

  const rounded = (amounts) => Object.fromEntries(Object.entries(amounts).map(([name, amount]) => [name, round(amount)]));

  /** One bar of the charts: its products add up to the revenue, and so do profit, fees and developers. */
  function bar(entries) {
    const { products, revenue, profit, fees, developers, downloads } = summarize(entries);
    const byProduct = Object.entries(products).map(([product, stores]) => [product, round(stores.reduce((sum, store) => sum + store.revenue, 0))]);
    return { revenue, profit, fees, developers: round(developers + downloads), ...Object.fromEntries(byProduct) };
  }

  function between(days, from, to) {
    return [...days].filter(([day]) => day >= from && day <= to).map(([, entry]) => entry);
  }

  /** Bars per month since the first sale, at least `least`. */
  function monthly({ days } = load(), least = 12) {
    const groups = new Map();
    for (const [day, entry] of days) {
      const month = day.slice(0, 7);
      if (!groups.has(month)) groups.set(month, []);
      groups.get(month).push(entry);
    }
    const today = new Date(now());
    const monthAgo = (count) => isoDay(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - count, 1)).slice(0, 7);
    const first = [...groups.keys(), monthAgo(least - 1)].sort()[0];
    const months = [];
    for (let count = 0; months[0] !== first; count++) months.unshift(monthAgo(count));
    return months.map((month) => ({ month, ...bar(groups.get(month) || []) }));
  }

  /** For the Overview tab: each period next to the one before, and all days of a year. */
  function overview() {
    const data = load();
    const { days, periods, unknown } = data;
    const daysAgo = (count) => isoDay(now() - count * DAY);
    // The newest month comes last. Its time counts, not the one of an older month that was loaded later.
    const google = periods.filter(({ store }) => store === GOOGLE);
    const apple = periods.filter(({ store }) => store === APPLE);
    const thisMonth = monthOf(now());
    // As far back as the longest period and the one before it.
    let hasOlderMonths = true;
    for (let month = monthOf(now() - 2 * PERIODS.at(-1) * DAY); month < thisMonth; month = addMonths(month, 1)) {
      if (!google.some(({ period }) => period === month)) hasOlderMonths = false;
    }
    return {
      periods: Object.fromEntries(
        PERIODS.map((length) => [
          length,
          {
            current: {
              ...summarize(between(days, daysAgo(length - 1), daysAgo(0))),
              unknownOrders: unknown.filter(({ day }) => day >= daysAgo(length - 1)).reduce((sum, { count }) => sum + count, 0),
            },
            previous: summarize(between(days, daysAgo(length * 2 - 1), daysAgo(length))),
          },
        ]),
      ),
      daily: Array.from({ length: 365 }, (_, index) => daysAgo(364 - index)).map((day) => ({ day, ...bar(days.has(day) ? [days.get(day)] : []) })),
      monthly: monthly(data),
      stores: {
        // The lock of server/crons/updateStoreSales.js. One of a process that stopped no longer counts after 5 minutes.
        loading: all("SELECT 1 FROM work_lock WHERE name = 'cron:store-sales' AND seen_at > ?", now() - 300_000).length > 0,
        google: {
          syncedAt: google.at(-1)?.syncedAt || null,
          // Each month is loaded by itself, the newest first. One that just began is not missing: see `isNewMonth`.
          hasThisMonth: isNewMonth(now(), NEXT_LOAD) || google.some(({ period }) => period === thisMonth),
          hasOlderMonths,
          estimated: google.filter(({ source }) => source === 'sales').map(({ period }) => period),
        },
        apple: { syncedAt: apple.at(-1)?.syncedAt || null, since: apple[0]?.period || null },
      },
    };
  }

  return { monthly: () => monthly(), overview };
}

module.exports = { createRevenue };
