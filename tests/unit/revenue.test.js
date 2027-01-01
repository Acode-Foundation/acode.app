import Database from 'better-sqlite3';
import { createRevenue } from '../../server/lib/revenue';
import { isNewMonth } from '../../server/lib/storeSales';
import migration from '../../server/migrations/025_add_store_sales';

const NOW = Date.parse('2026-12-31T12:00:00Z');
let db;
let revenue;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE purchase_order (order_id TEXT, provider TEXT, amount REAL, currency TEXT, state TEXT, created_at TEXT);
    CREATE TABLE user (id INTEGER PRIMARY KEY, pro_purchase_token TEXT, pro_purchased_at TEXT);
    CREATE TABLE razorpay_order (user_id INTEGER, razorpay_payment_id TEXT, razorpay_order_id TEXT, product_type TEXT, amount_inr REAL, currency TEXT, status TEXT, created_at TEXT, updated_at TEXT, paid_at TEXT);
    CREATE TABLE sponsor (order_id TEXT, tier TEXT, amount INTEGER, status INTEGER, package_name TEXT, created_at TEXT);
    CREATE TABLE user_earnings (user_id INTEGER, year INTEGER, month INTEGER, amount REAL);
    CREATE TABLE download (package_name TEXT, created_at TEXT);
    CREATE TABLE app_config (key TEXT, value TEXT);
    CREATE TABLE active_run (name TEXT, detail TEXT, seen_at INTEGER);
    CREATE TABLE work_lock (name TEXT, seen_at INTEGER);
  `);
  migration.up(db);
  revenue = createRevenue(db, { sponsorAmount: ({ amount }) => ({ amount: amount ?? 100 }), now: () => NOW });
});
afterEach(() => db.close());

function insert(table, ...rows) {
  for (const row of rows) {
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${keys}) VALUES (${keys.map(() => '?')})`).run(...Object.values(row));
  }
}
const storeDay = (day, product, amounts, store = 'google_play') =>
  insert('store_sales_day', { store, period: day.slice(0, 7), day, product, orders: 1, ...amounts });
const covered = (period, source = 'earnings', store = 'google_play') =>
  insert('store_sales_period', { store, period, source, synced_at: '2026-12-31T09:20:00.000Z' });
const source = (summary, product, store) => summary.products[product].find((entry) => entry.store === store);
const current = (period = 30) => revenue.overview().periods[period].current;

it('gives zeros without any sales', () => {
  const { periods, daily, monthly, stores } = revenue.overview();
  expect(Object.keys(periods)).toEqual(['1', '7', '30', '365']);
  for (const { current: now, previous } of Object.values(periods)) {
    expect(now).toMatchObject({ revenue: 0, profit: 0, orders: 0 });
    expect(previous.revenue).toBe(0);
  }
  expect(daily).toHaveLength(365);
  expect(daily.at(-1).day).toBe('2026-12-31');
  expect(monthly).toHaveLength(12);
  expect(stores).toEqual({
    loading: false,
    google: { syncedAt: null, estimated: [], hasThisMonth: false, hasOlderMonths: false },
    apple: { syncedAt: null, since: null },
  });
});

it('splits every product by store into fees, the share of developers and profit', () => {
  covered('2026-12', 'sales');
  storeDay('2026-12-20', 'plugin', { revenue: 1000, fee: 200 });
  storeDay('2026-12-20', 'pro', { revenue: 1000, fee: 200 });
  storeDay('2026-12-20', 'pro', { revenue: 1000, fee: 150 }, 'app_store');
  insert('purchase_order', { order_id: 'o1', provider: 'razorpay', amount: 1000, currency: 'INR', state: '0', created_at: '2026-12-20 10:00:00' });
  insert('razorpay_order', {
    razorpay_order_id: 'p1',
    product_type: 'acode_pro',
    amount_inr: 1000,
    currency: 'USD',
    status: 'paid',
    created_at: '2026-12-20 10:00:00',
  });
  insert('sponsor', { order_id: 's1', amount: 1000, status: 0, package_name: 'web', created_at: '2026-12-20T10:00:00.000Z' });
  insert('sponsor', { order_id: 's2', amount: 1000, status: 0, package_name: 'app.acode', created_at: '2026-12-20 10:00:00' });
  const now = current();
  expect(source(now, 'plugins', 'play')).toMatchObject({ revenue: 1000, fees: 200, developers: 680, profit: 120 });
  expect(source(now, 'plugins', 'website')).toMatchObject({ revenue: 1000, fees: 23.6, developers: 700, profit: 276.4 });
  expect(source(now, 'pro', 'play')).toMatchObject({ profit: 800 });
  expect(source(now, 'pro', 'apple')).toMatchObject({ profit: 850 });
  // From abroad.
  expect(source(now, 'pro', 'website')).toMatchObject({ profit: 964.6 });
  expect(source(now, 'sponsors', 'website')).toMatchObject({ profit: 976.4 });
  expect(source(now, 'sponsors', 'apple')).toMatchObject({ profit: 850 });
  expect(now.revenue).toBe(7000);
  expect(now.profit + now.fees + now.developers + now.downloads).toBeCloseTo(now.revenue);
});

it('does not count orders of Google Play again that are in its reports', () => {
  covered('2026-12', 'sales');
  storeDay('2026-12-20', 'plugin', { revenue: 100, fee: 15 });
  storeDay('2026-12-20', 'sponsor', { revenue: 100, fee: 15 });
  const day = '2026-12-20 10:00:00';
  insert('purchase_order', { order_id: 'GPA.1', provider: 'google_play', amount: 100, currency: 'INR', state: '0', created_at: day });
  insert('sponsor', { order_id: 'GPA.2', amount: 100, status: 0, package_name: 'com.foxdebug.acodefree', created_at: day });
  expect(current().revenue).toBe(200);
  // Without the report they are all that is known.
  db.exec('DELETE FROM store_sales_day; DELETE FROM store_sales_period;');
  expect(current().revenue).toBe(200);
});

it('leaves out what was not paid, refunded, or bought by testers', () => {
  const day = '2026-12-20 10:00:00';
  insert('purchase_order', { order_id: 'a', provider: 'razorpay', amount: 100, state: '1', created_at: day });
  insert('razorpay_order', { product_type: 'acode_pro', amount_inr: 100, status: 'refunding', created_at: day });
  insert('sponsor', { order_id: 'b', amount: 100, status: 2, package_name: 'web', created_at: day });
  insert('sponsor', { order_id: 'appstore:Sandbox:1', amount: 100, status: 0, package_name: 'app.acode', created_at: day });
  expect(current()).toMatchObject({ revenue: 0, orders: 0 });
});

it('says how many orders of a period have no amount in INR', () => {
  const order = { provider: 'razorpay', amount: 5, currency: 'USD', state: '0' };
  insert(
    'purchase_order',
    { ...order, order_id: 'known', created_at: '2026-12-20 10:00:00' },
    { ...order, order_id: 'old', created_at: '2026-06-01 10:00:00' },
  );
  insert('razorpay_order', {
    razorpay_order_id: 'known',
    product_type: 'plugin',
    amount_inr: 420,
    currency: 'USD',
    status: 'paid',
    created_at: '2026-12-20 10:00:00',
  });
  const { periods } = revenue.overview();
  expect(periods[30].current).toMatchObject({ revenue: 420, unknownOrders: 0 });
  expect(periods[365].current).toMatchObject({ revenue: 420, orders: 2, unknownOrders: 1 });
});

it('counts finished months with what developers were credited, unless it is on hold', () => {
  covered('2026-11');
  storeDay('2026-11-15', 'plugin', { revenue: 1000, fee: 0 });
  const november = () => revenue.monthly().find(({ month }) => month === '2026-11');
  expect(november()).toMatchObject({ developers: 850, profit: 150 });
  // The rest is for downloads.
  insert('user_earnings', { user_id: 1, year: 2026, month: 10, amount: 880 });
  expect(november().developers).toBeCloseTo(880);
  expect(november().profit).toBeCloseTo(120);
  db.exec('UPDATE user_earnings SET amount = 500');
  expect(november()).toMatchObject({ developers: 500, profit: 500 });
  insert('app_config', { key: 'earnings-hold:7:2026:10:EARNINGS_RUN_FAILED', value: 'x' });
  expect(november()).toMatchObject({ developers: 850, profit: 150 });
});

it('does not take a month for finished while its earnings are being calculated', () => {
  covered('2026-11');
  storeDay('2026-11-15', 'plugin', { revenue: 1000, fee: 0 });
  insert('user_earnings', { user_id: 1, year: 2026, month: 10, amount: 5 });
  const november = () => revenue.monthly().find(({ month }) => month === '2026-11');
  insert('active_run', { name: 'earnings', detail: '2026:10', seen_at: NOW });
  expect(november()).toMatchObject({ developers: 850, profit: 150 });
  db.exec("UPDATE active_run SET detail = '2026:9'");
  expect(november()).toMatchObject({ developers: 5, profit: 995 });
});

it('counts downloads until their month is calculated', () => {
  const download = { package_name: 'com.foxdebug.acodefree' };
  insert('user_earnings', { user_id: 1, year: 2026, month: 10, amount: 30 });
  insert(
    'download',
    { ...download, created_at: '2026-11-20 00:00:00' },
    { ...download, created_at: '2026-12-20 00:00:00' },
    { package_name: 'com.foxdebug.acode', created_at: '2026-12-20 00:00:00' },
  );
  const months = Object.fromEntries(revenue.monthly().map(({ month, developers }) => [month, developers]));
  expect(months['2026-11']).toBeCloseTo(30);
  expect(months['2026-12']).toBeCloseTo(0.01);
});

it('still counts downloads of a month that is only partly calculated, because it is on hold', () => {
  covered('2026-12');
  storeDay('2026-12-15', 'plugin', { revenue: 10000, fee: 1680 });
  const add = db.prepare("INSERT INTO download VALUES ('com.foxdebug.acodefree', ?)");
  for (let index = 0; index < 1000; index++) add.run(index < 600 ? '2026-11-20 00:00:00' : '2026-12-20 00:00:00');
  const developers = (name) => revenue.monthly().find(({ month }) => month === name).developers;
  expect(developers('2026-12')).toBeCloseTo(7072 + 4.8);
  // November is held, and the later month is finished.
  insert('user_earnings', { user_id: 1, year: 2026, month: 10, amount: 1 }, { user_id: 1, year: 2026, month: 11, amount: 7100 });
  insert('app_config', { key: 'earnings-hold:7:2026:10:EARNINGS_RUN_FAILED', value: 'x' });
  expect(developers('2026-11')).toBeCloseTo(7.2);
  expect(developers('2026-12')).toBeCloseTo(7100);
});

it('counts a sale once in the first hours of a month, when it is still the last one for Google', () => {
  covered('2026-11');
  insert('store_sales_day', { store: 'google_play', period: '2026-11', day: '2026-12-01', product: 'plugin', orders: 1, revenue: 100, fee: 0 });
  insert('store_sales_day', { store: 'google_play', period: '2026-11', day: '2026-12-01', product: 'pro', orders: 1, revenue: 50, fee: 0 });
  insert('purchase_order', {
    order_id: 'GPA.1',
    provider: 'google_play',
    amount: 100,
    currency: 'INR',
    state: '0',
    created_at: '2026-12-01 02:00:00',
  });
  insert('sponsor', { order_id: 'GPA.2', amount: 100, status: 0, package_name: 'com.foxdebug.acodefree', created_at: '2026-12-01T07:59:00.000Z' });
  expect(current(365)).toMatchObject({ orders: 2, revenue: 150 });
  // From 8:00 on it is a new month for Google, too, whose report isn't there yet.
  insert('purchase_order', {
    order_id: 'GPA.3',
    provider: 'google_play',
    amount: 30,
    currency: 'INR',
    state: '0',
    created_at: '2026-12-01 08:00:00',
  });
  expect(current(365)).toMatchObject({ orders: 3, revenue: 180 });
  // Until a report has the first hours, the orders of the app are counted.
  db.exec("UPDATE store_sales_period SET source = 'sales'");
  expect(current(365)).toMatchObject({ orders: 3, revenue: 180 });
  db.exec('DELETE FROM store_sales_day');
  expect(current(365)).toMatchObject({ orders: 3, revenue: 230 });
  db.exec("UPDATE store_sales_period SET source = 'earnings'");
  expect(current(365)).toMatchObject({ orders: 1, revenue: 30 });
  // The other way round, the report of the new month doesn't have the first hours.
  db.exec("UPDATE store_sales_period SET period = '2026-12', source = 'sales'");
  expect(current(365)).toMatchObject({ orders: 2, revenue: 200 });
});

it('uses the higher fee for sponsors from abroad', () => {
  const paid = { amount: 5000, status: 0, package_name: 'web', created_at: '2026-12-20 10:00:00' };
  insert('sponsor', { ...paid, order_id: 'usd' }, { ...paid, order_id: 'old' });
  insert('razorpay_order', {
    razorpay_order_id: 'usd',
    product_type: 'sponsor',
    amount_inr: 5000,
    currency: 'USD',
    status: 'paid',
    created_at: paid.created_at,
  });
  expect(source(current(), 'sponsors', 'website')).toMatchObject({ orders: 2, fees: 177 + 118 });
});

it('counts Pro on the website on the day of the payment, not of the first try', () => {
  const order = { product_type: 'acode_pro', amount_inr: 500, currency: 'INR', status: 'paid', created_at: '2026-12-01 10:00:00' };
  insert(
    'user',
    { id: 1, pro_purchase_token: 'pay_1', pro_purchased_at: '2026-12-31 10:00:00' },
    { id: 2, pro_purchase_token: 'pay_9', pro_purchased_at: '2026-12-31 10:00:00' },
  );
  insert('razorpay_order', { ...order, user_id: 1, razorpay_payment_id: 'pay_1' }, { ...order, user_id: 2, razorpay_payment_id: 'pay_2' });
  expect(current(1)).toMatchObject({ revenue: 500, orders: 1 });
  expect(revenue.overview().daily.find(({ day }) => day === '2026-12-01').revenue).toBe(500);
  // Deleting the account keeps only the date.
  db.exec('UPDATE user SET pro_purchase_token = NULL WHERE id = 1');
  expect(current(1)).toMatchObject({ revenue: 500, orders: 1 });
});

it('counts refunded sales in every store alike', () => {
  covered('2026-12');
  storeDay('2026-12-20', 'pro', { revenue: 0, fee: 0, refunds: 1 });
  const day = '2026-12-20 10:00:00';
  // The first try can be long before the payment.
  const order = { amount_inr: 100, currency: 'INR', status: 'refunded', created_at: '2026-06-01 10:00:00', paid_at: day, updated_at: day };
  insert('razorpay_order', { ...order, product_type: 'plugin' }, { ...order, product_type: 'acode_pro' });
  insert('razorpay_order', { ...order, product_type: 'sponsor', razorpay_order_id: 'web' });
  insert('purchase_order', { order_id: 'x', provider: 'razorpay', amount: 0, state: '1', created_at: day });
  const sponsor = { amount: 100, status: 1, created_at: day };
  insert('sponsor', { ...sponsor, order_id: 'web', package_name: 'web' }, { ...sponsor, order_id: 'appstore:1', package_name: 'app.acode' });
  // In the report already.
  insert('sponsor', { ...sponsor, order_id: 'GPA.1', package_name: 'com.foxdebug.acodefree' });
  const now = current();
  expect(now).toMatchObject({ revenue: 0, profit: 0, orders: 5, refunds: 5 });
  expect(source(now, 'plugins', 'website').orders).toBe(1);
  expect(source(now, 'sponsors', 'apple').orders).toBe(1);
  // The refund did not find the sponsor.
  db.exec("UPDATE sponsor SET status = 0 WHERE order_id = 'web'");
  expect(current()).toEqual(now);
});

it('says whether a month of the last two years is missing on Google Play', () => {
  const hasOlderMonths = () => revenue.overview().stores.google.hasOlderMonths;
  for (let count = 1; count <= 24; count++) covered(new Date(Date.UTC(2026, 11 - count, 1)).toISOString().slice(0, 7));
  expect(hasOlderMonths()).toBe(true);
  db.exec("DELETE FROM store_sales_period WHERE period = '2025-07'");
  expect(hasOlderMonths()).toBe(false);
});

it('says that sales are being loaded, but not for a run whose process stopped', () => {
  const isLoading = () => revenue.overview().stores.loading;
  insert('work_lock', { name: 'plugin:p', seen_at: NOW });
  expect(isLoading()).toBe(false);
  insert('work_lock', { name: 'cron:store-sales', seen_at: NOW - 60_000 });
  expect(isLoading()).toBe(true);
  db.prepare('UPDATE work_lock SET seen_at = ?').run(NOW - 300_000);
  expect(isLoading()).toBe(false);
});

it('counts a refunded sale of the website on its own day, and the refund on its day', () => {
  const order = { amount_inr: 100, status: 'refunded', updated_at: '2026-12-31 00:30:00' };
  insert('razorpay_order', { ...order, product_type: 'acode_pro', created_at: '2026-06-01 10:00:00', paid_at: '2026-12-30 23:50:00' });
  // Orders from before the date was kept.
  insert('razorpay_order', { ...order, product_type: 'plugin', razorpay_order_id: 'old', created_at: '2026-06-01 10:00:00' });
  insert('purchase_order', { order_id: 'old', provider: 'razorpay', amount: 0, state: '1', created_at: '2026-12-30 23:50:00' });
  insert('razorpay_order', { ...order, product_type: 'sponsor', created_at: '2026-12-30 23:50:00' });
  const { current: today, previous: yesterday } = revenue.overview().periods[1];
  expect(today).toMatchObject({ orders: 0, refunds: 3 });
  expect(yesterday).toMatchObject({ orders: 3, refunds: 0 });
});

it('still counts the payment of a sponsor that an admin deleted', () => {
  const order = { product_type: 'sponsor', amount_inr: 5000, currency: 'INR', created_at: '2026-12-20 10:00:00' };
  insert('razorpay_order', { ...order, razorpay_order_id: 'a', status: 'paid' }, { ...order, razorpay_order_id: 'b', status: 'created' });
  insert('sponsor', { order_id: 'a', amount: 5000, status: 0, package_name: 'web', created_at: '2026-12-20 10:00:00' });
  const before = current();
  expect(before).toMatchObject({ revenue: 5000, orders: 1 });
  db.exec('DELETE FROM sponsor');
  expect(current()).toEqual(before);
});

it('takes the time of the last update from the newest month', () => {
  covered('2026-12', 'sales');
  insert('store_sales_period', { store: 'google_play', period: '2026-11', source: 'earnings', synced_at: '2026-12-31T11:00:00.000Z' });
  const google = () => revenue.overview().stores.google;
  expect(google()).toMatchObject({ syncedAt: '2026-12-31T09:20:00.000Z', hasThisMonth: true });
  db.exec("DELETE FROM store_sales_period WHERE period = '2026-12'");
  expect(google()).toMatchObject({ syncedAt: '2026-12-31T11:00:00.000Z', hasThisMonth: false });
});

it('does not call a month of Google Play missing when it begins, until a load could look for its report again', () => {
  covered('2026-12', 'sales');
  const hasThisMonth = (time) =>
    createRevenue(db, { sponsorAmount: () => ({ amount: 100 }), now: () => Date.parse(time) }).overview().stores.google.hasThisMonth;
  // A month of Google begins at midnight in Pacific time: 08:00 UTC in winter and 07:00 in summer.
  expect(hasThisMonth('2027-01-01T07:59:00Z')).toBe(true);
  expect(hasThisMonth('2027-01-01T08:00:00Z')).toBe(true);
  // A load may warn about the report after 24 hours. The next one is up to three hours later, and the tab waits for it.
  expect(isNewMonth(Date.parse('2027-01-02T07:59:00Z'))).toBe(true);
  expect(isNewMonth(Date.parse('2027-01-02T08:00:00Z'))).toBe(false);
  expect(hasThisMonth('2027-01-02T11:20:00Z')).toBe(true);
  expect(hasThisMonth('2027-01-02T11:59:00Z')).toBe(true);
  expect(hasThisMonth('2027-01-02T12:00:00Z')).toBe(false);
  expect(hasThisMonth('2027-07-02T10:59:00Z')).toBe(true);
  expect(hasThisMonth('2027-07-02T11:00:00Z')).toBe(false);
  covered('2027-01', 'sales');
  expect(hasThisMonth('2027-01-02T12:00:00Z')).toBe(true);
});

it('compares each period with the one right before it', () => {
  covered('2026-12', 'sales');
  for (const [day, amount] of [
    ['2026-12-31', 1],
    ['2026-12-30', 10],
    ['2026-12-25', 100],
    ['2026-12-24', 1000],
  ])
    storeDay(day, 'pro', { revenue: amount, fee: 0 });
  const { periods, daily } = revenue.overview();
  const totals = (period) => [periods[period].current.revenue, periods[period].previous.revenue];
  expect(totals(1)).toEqual([1, 10]);
  expect(totals(7)).toEqual([111, 1000]);
  expect(totals(30)).toEqual([1111, 0]);
  expect(daily.at(-2)).toMatchObject({ day: '2026-12-30', revenue: 10, pro: 10, plugins: 0, profit: 10 });
});
