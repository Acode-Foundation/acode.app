const { Environment, InAppOwnershipType, NotificationTypeV2, VerificationStatus } = require('@apple/app-store-server-library');
const { TIER_ORDER } = require('../../shared/sponsorTiers');
const { APPLE_FEE, GOOGLE_FEE } = require('./revenueRates');
const log = require('./log')('store');

/**
 * Sales in the stores per day, for the revenue of the admin panel (revenue.js). The app doesn't report most of them, so they come
 * from the reports of Google Play and the notifications of the App Store. A month is always replaced as a whole, so that loading
 * it again counts nothing twice. If it can't be loaded, the numbers from before stay.
 *
 * A month of Google Play is one in Pacific time, like in its earnings reports, but the days are UTC as everywhere else.
 */
const GOOGLE = 'google_play';
const APPLE = 'app_store';
const DAY = 86_400_000;
/** The earnings of developers are known since then. Older months have several reports each, for different products. */
const FIRST_MONTH = '2023-01';
/** The App Store keeps its notifications for 180 days. */
const APPLE_HISTORY = 179 * DAY;

const PAID_APP = 'com.foxdebug.acode';
const PACKAGES = [PAID_APP, 'com.foxdebug.acodefree'];
/** The second one is from before the products had a name of their own. */
const PRO_PRODUCTS = ['acode_pro_new', 'acode_pro'];
/** Along with a tier that is no longer sold. */
const SPONSOR_PRODUCTS = [...TIER_ORDER, 'basic'];

const pacificMonth = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit' });
const monthOf = (time) => pacificMonth.format(time).slice(0, 7);
const isoDay = (time) => new Date(time).toISOString().slice(0, 10);
/** A load comes every three hours and takes a minute or two. */
const NEXT_LOAD = 4 * 3_600_000;
/**
 * Google has no sales report of a month when it begins, so in its first 24 hours nothing is missing. After that a load warns
 * about a month without one. The Revenue tab waits for that load (`wait`), or it would point to a log that has nothing yet.
 * @param {number} now
 * @param {number} [wait]
 */
const isNewMonth = (now, wait = 0) => monthOf(now - DAY - wait) !== monthOf(now);

function addMonths(month, count) {
  const [year, number] = month.split('-').map(Number);
  return isoDay(Date.UTC(year, number - 1 + count, 1)).slice(0, 7);
}

/** @returns {'pro' | 'plugin' | 'sponsor' | 'other'} */
function productOf(packageName, sku) {
  if (PRO_PRODUCTS.includes(sku) || (packageName === PAID_APP && !sku)) return 'pro';
  if (SPONSOR_PRODUCTS.includes(sku)) return 'sponsor';
  return sku.startsWith('plugin_') ? 'plugin' : 'other';
}

/** Adds up sales per day and product. */
function createTotals() {
  const totals = new Map();
  return {
    rows: () => [...totals.values()],
    add(time, product, amounts) {
      const day = isoDay(time);
      const key = `${day} ${product}`;
      if (!totals.has(key)) totals.set(key, { day, product, orders: 0, refunds: 0, revenue: 0, fee: 0 });
      const total = totals.get(key);
      for (const [name, amount] of Object.entries(amounts)) total[name] += amount;
    },
  };
}

/** @throws {Error} so that a changed report is never read as a month without sales */
function readNumber(value, name) {
  const number = Number(String(value ?? '').replaceAll(',', '') || Number.NaN);
  if (!Number.isFinite(number)) throw new Error(`A report of Google Play has no usable ${name}`);
  return number;
}

/**
 * The exact amounts of a month that is over, in INR and without the tax of the buyer. Tax that Google keeps for the whole account
 * is shared among all products by their revenue.
 * @param {object[]} report Earnings report
 */
function readEarnings(report) {
  const totals = createTotals();
  let withheld = 0;
  let accountRevenue = 0;
  for (const row of report) {
    const amount = readNumber(row['Amount (Merchant Currency)'], 'amount');
    if (row['Merchant Currency'] !== 'INR') throw new Error('An earnings report of Google Play is not in INR');
    const type = row['Transaction Type'];
    const packageName = row['Package ID'] || row['Product id'] || '';
    if (!packageName) {
      withheld -= amount;
      continue;
    }
    const isFee = type.startsWith('Google fee');
    if (!isFee) accountRevenue += amount;
    if (!PACKAGES.includes(packageName)) continue;
    const time = Date.parse(`${row['Transaction Date']} ${row['Transaction Time']}`);
    if (Number.isNaN(time)) throw new Error('An earnings report of Google Play has no usable date');
    totals.add(time, productOf(packageName, row['Sku Id'] || ''), {
      [isFee ? 'fee' : 'revenue']: isFee ? -amount : amount,
      orders: type === 'Charge' ? 1 : 0,
      refunds: type === 'Charge refund' ? 1 : 0,
    });
  }
  const share = accountRevenue > 0 ? withheld / accountRevenue : 0;
  return totals.rows().map((row) => ({ ...row, fee: row.fee + row.revenue * share }));
}

/**
 * Sales of a month whose earnings report is not there yet. The prices are converted with the rates of today.
 * @param {object[]} report Rows of sales reports. They are files of UTC months, so a month needs the rows of two
 * @param {string} month Only sales of this month are read
 * @param {Record<string, number>} rates What one INR is worth
 */
function readSales(report, month, rates) {
  const totals = createTotals();
  for (const row of report) {
    const packageName = row['Package ID'] || row['Product ID'];
    if (!PACKAGES.includes(packageName)) continue;
    const time = readNumber(row['Order Charged Timestamp'], 'date') * 1000;
    if (monthOf(time) !== month) continue;
    const price = toInr(readNumber(row['Item Price'], 'price'), row['Currency of Sale'], rates);
    const isSale = row['Financial Status'] === 'Charged';
    const revenue = isSale ? price : -Math.abs(price);
    totals.add(time, productOf(packageName, row['SKU ID'] || ''), {
      orders: isSale ? 1 : 0,
      refunds: isSale ? 0 : 1,
      revenue,
      fee: revenue * GOOGLE_FEE,
    });
  }
  return totals.rows();
}

function toInr(amount, currency, rates) {
  if (currency === 'INR') return amount;
  const rate = Number(rates?.[currency]);
  if (!(rate > 0)) throw new Error(`No exchange rate for ${currency}`);
  return amount / rate;
}

/** Google Play: the newest months first. The exact numbers of a month are only loaded once. */
async function syncGooglePlay({ db, now, downloadReport, getRates }) {
  const exact = new Set(db.prepare("SELECT period FROM store_sales_period WHERE store = ? AND source = 'earnings'").pluck().all(GOOGLE));
  const newest = isoDay(now).slice(0, 7);
  const sales = new Map();
  const loadSales = async (month) => {
    if (month > newest) return [];
    if (!sales.has(month)) sales.set(month, downloadReport(...month.split('-').map(Number), 'sales'));
    return sales.get(month);
  };
  const current = monthOf(now);
  const unpublished = [];
  let problem;
  for (let month = current; month >= FIRST_MONTH; month = addMonths(month, -1)) {
    if (exact.has(month)) continue;
    if (month < current) {
      const report = await downloadReport(...month.split('-').map(Number), 'earnings');
      if (report.length) {
        save(db, GOOGLE, month, 'earnings', readEarnings(report), now);
        continue;
      }
    }
    try {
      const reports = [await loadSales(month), await loadSales(addMonths(month, 1))];
      if (reports[0].missing) {
        // Later the Revenue tab calls the month missing, and points to the log.
        if (month < current || !isNewMonth(now)) unpublished.push(month);
        continue;
      }
      // The last hours of the month are in the report of the next one. If that is missing, what it had before stays.
      const until = reports[1].missing ? `${addMonths(month, 1)}-01` : undefined;
      const rates = (await getRates())?.rates;
      save(db, GOOGLE, month, 'sales', readSales(reports.flat(), month, rates), now, until);
    } catch (error) {
      // Such as without exchange rates, or with a broken sales report, which the exact months before don't need.
      problem ||= error;
    }
  }
  if (unpublished.length) log.warn('Sales reports of Google Play are missing', { months: unpublished.join(', ') });
  if (problem) throw problem;
}

/**
 * Pro in the App Store. Sponsorships are read from their own table, where every one of them is, because the app has to register
 * it. Months before the first notification are left out, since nobody knows whether something was sold then.
 */
async function syncAppStore({ db, now, askAppStore, readNotification, getRates }) {
  const windowStart = now - APPLE_HISTORY;
  const notifications = new Map();
  const tokens = new Set();
  let token = null;
  while (true) {
    const answer = await askAppStore(Environment.PRODUCTION, (client) =>
      client.getNotificationHistory(token, { startDate: windowStart, endDate: now }),
    );
    for (const { signedPayload } of answer.notificationHistory || []) {
      // Apple changes its certificates, so one that signed an old notification can have expired since.
      const notification = await readNotification(signedPayload, { online: false });
      notifications.set(notification.notificationUUID, notification);
    }
    if (!answer.hasMore) break;
    token = answer.paginationToken;
    // The same page again would never end.
    if (!token || tokens.has(token)) throw new Error('The App Store did not send the next page of its notifications');
    tokens.add(token);
  }
  if (!notifications.size) return;
  const rates = (await getRates())?.rates;
  const totals = createTotals();
  let first = now;
  for (const { notificationType: type, signedDate, transaction, transactionError } of notifications.values()) {
    first = Math.min(first, signedDate);
    if (transactionError) throw transactionError;
    if (!PRO_PRODUCTS.includes(transaction?.productId) || transaction.inAppOwnershipType === InAppOwnershipType.FAMILY_SHARED) continue;
    const direction = {
      [NotificationTypeV2.ONE_TIME_CHARGE]: 1,
      [NotificationTypeV2.REFUND]: -1,
      [NotificationTypeV2.REFUND_REVERSED]: 1,
    }[type];
    if (!direction) continue;
    const isSale = type === NotificationTypeV2.ONE_TIME_CHARGE;
    // In thousandths of the currency.
    const revenue = direction * toInr(transaction.price / 1000, transaction.currency, rates);
    totals.add(isSale ? transaction.purchaseDate : signedDate, 'pro', {
      orders: isSale ? 1 : 0,
      refunds: isSale ? 0 : -direction,
      revenue,
      fee: revenue * APPLE_FEE,
    });
  }
  const rows = totals.rows();
  const firstKnown = db.prepare('SELECT MIN(period) FROM store_sales_period WHERE store = ?').pluck().get(APPLE);
  // The first month of the history is no longer whole, unless notifications only started in it.
  const wholeMonth = addMonths(isoDay(windowStart).slice(0, 7), 1);
  const from = firstKnown ? [firstKnown, wholeMonth].sort().at(-1) : isoDay(first).slice(0, 7);
  for (let month = isoDay(now).slice(0, 7); month >= from; month = addMonths(month, -1)) {
    save(
      db,
      APPLE,
      month,
      'notifications',
      rows.filter(({ day }) => day.startsWith(month)),
      now,
    );
  }
}

/** @param {string} [until] Replaces only the days before this one */
function save(db, store, period, source, rows, now, until = '9999') {
  const insert = db.prepare(`INSERT OR REPLACE INTO store_sales_day (store, period, day, product, orders, refunds, revenue, fee)
    VALUES (@store, @period, @day, @product, @orders, @refunds, @revenue, @fee)`);
  db.transaction(() => {
    db.prepare('DELETE FROM store_sales_day WHERE store = ? AND period = ? AND day < ?').run(store, period, until);
    for (const row of rows) insert.run({ ...row, store, period });
    db.prepare('INSERT OR REPLACE INTO store_sales_period (store, period, source, synced_at) VALUES (?, ?, ?, ?)').run(
      store,
      period,
      source,
      new Date(now).toISOString(),
    );
  }).immediate();
}

/** The library of Apple leaves the message of its errors empty. */
function describe(error) {
  if (error.message) return error.message;
  const { name, httpStatusCode, apiError, errorMessage, status, cause } = error;
  return [name, httpStatusCode, apiError, errorMessage, VerificationStatus[status], cause?.message].filter(Boolean).join(' ');
}

/**
 * Loads what is new in both stores. One of them can fail without the other.
 * @param {object} [services] For tests
 * @throws {Error} with everything that failed
 */
async function syncStoreSales(services = {}) {
  const options = {
    db: services.db || require('./db'),
    now: services.now ?? Date.now(),
    downloadReport: services.downloadReport || require('./downloadGr'),
    getRates: services.getRates || require('./exchangeRates').getRates,
    askAppStore: services.askAppStore || require('./appleSponsorPurchase').askAppStore,
    readNotification: services.readNotification || require('./appStoreNotification').readAppStoreNotification,
  };
  const problems = [];
  for (const [name, sync] of [
    ['Google Play', syncGooglePlay],
    ['App Store', syncAppStore],
  ]) {
    try {
      await sync(options);
    } catch (error) {
      const reason = describe(error);
      log.error('Sales of a store not loaded', { store: name, error: error.message ? error : reason });
      problems.push(`${name}: ${reason}`);
    }
  }
  if (problems.length) throw new Error(problems.join(' '));
}

module.exports = { APPLE, GOOGLE, NEXT_LOAD, addMonths, isNewMonth, monthOf, readEarnings, readSales, syncStoreSales };
