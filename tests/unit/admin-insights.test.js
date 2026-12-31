const Database = require('better-sqlite3');
const { createInsights } = require('../../server/lib/adminInsights');

const NOW = Date.parse('2026-12-25T10:00:00Z');
const tiers = { crystal: { price: 100 }, gold: { price: 1000 } };
let db;
let insights;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE user (id INTEGER PRIMARY KEY, name TEXT, verified INTEGER, acode_pro INTEGER, primary_auth TEXT, role TEXT DEFAULT 'user',
      pro_purchase_token TEXT, pro_purchased_at TEXT, created_at TEXT);
    CREATE TABLE pro_link_request (user_id INTEGER, store TEXT, status TEXT);
    CREATE TABLE login (user_id INTEGER, created_at TEXT);
    CREATE TABLE plugin (id TEXT, name TEXT, user_id INTEGER, price INTEGER, downloads INTEGER, status INTEGER, featured INTEGER DEFAULT 0,
      supported_editor TEXT, package_updated_at TEXT, created_at TEXT);
    CREATE TABLE download (plugin_id TEXT, package_name TEXT, created_at TEXT);
    CREATE TABLE comment (id INTEGER PRIMARY KEY, plugin_id TEXT, user_id INTEGER, comment TEXT, vote INTEGER, created_at TEXT);
    CREATE TABLE sponsor (id INTEGER PRIMARY KEY, name TEXT, email TEXT, tier TEXT, amount INTEGER, status INTEGER, package_name TEXT,
      public INTEGER DEFAULT 1, order_id TEXT, created_at TEXT, expires_at TEXT);
    CREATE TABLE purchase_order (id INTEGER PRIMARY KEY, plugin_id TEXT, amount REAL, currency TEXT, provider TEXT, order_id TEXT, state INTEGER, created_at TEXT);
    CREATE TABLE razorpay_order (id INTEGER PRIMARY KEY, user_id INTEGER, razorpay_payment_id TEXT, razorpay_order_id TEXT, product_type TEXT, amount_inr REAL, currency TEXT DEFAULT 'INR', status TEXT, created_at TEXT, updated_at TEXT, paid_at TEXT);
    CREATE TABLE payment (user_id INTEGER, amount REAL, status INTEGER, created_at TEXT);
    CREATE TABLE user_earnings (user_id INTEGER, year INTEGER, month INTEGER, amount REAL, payment_id INTEGER);
    CREATE TABLE payment_method (user_id INTEGER, paypal_email TEXT, is_default INTEGER, is_deleted INTEGER);
    CREATE TABLE app_config (key TEXT, value TEXT);
    CREATE TABLE active_run (name TEXT, detail TEXT, seen_at INTEGER);
    CREATE TABLE work_lock (name TEXT, seen_at INTEGER);
  `);
  require('../../server/migrations/025_add_store_sales').up(db);
  insights = createInsights(db, { tiers, now: () => NOW });
});

afterEach(() => db.close());

function insert(table, rows) {
  for (const row of rows) {
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${keys}) VALUES (${keys.map(() => '?')})`).run(...Object.values(row));
  }
}

describe('users', () => {
  it('counts new and total users per period, with both date formats', () => {
    insert(
      'user',
      ['2024-02-01 00:00:00', '2026-11-30 23:59:59', '2026-12-20T23:59:59.000Z', '2026-12-21 00:00:00', '2026-12-25 09:00:00'].map((date) => ({
        created_at: date,
      })),
    );
    const { total, today, week, month, growth } = insights.users();
    expect({ total, today }).toEqual({ total: 5, today: 1 });
    expect(week).toEqual({ count: 3, previous: 0 });
    expect(month).toEqual({ count: 4, previous: 0 });
    expect(growth).toMatchObject({ start: '2024-02-01', before: 0 });
    expect(growth.counts).toHaveLength(1059);
    expect(growth.counts.slice(-6)).toEqual([1, 1, 0, 0, 0, 1]);
    expect(growth.counts.reduce((total, count) => total + count, 0)).toBe(5);
  });

  it('leaves deleted accounts out of the ways to sign in and of the latest users', () => {
    insert('user', [
      { name: 'Ann', primary_auth: 'google', created_at: '2026-12-20 00:00:00' },
      { name: 'Deleted', primary_auth: 'email', role: 'deleted', created_at: '2026-12-21 00:00:00' },
    ]);
    expect(insights.users().signIn).toEqual([{ name: 'Google', count: 1 }]);
    expect(insights.dashboard().recent.users.map(({ name }) => name)).toEqual(['Ann']);
  });

  it('counts Pro users by how they got it', () => {
    insert('user', [
      { id: 1, acode_pro: 1, pro_purchase_token: 'pay_1' },
      { id: 2, acode_pro: 1 },
      { id: 3, acode_pro: 1 },
      { id: 4, acode_pro: 0 },
      { id: 6, acode_pro: 1, pro_purchased_at: '2025-01-01 00:00:00' },
      { id: 5, acode_pro: 1, role: 'deleted' },
    ]);
    insert('pro_link_request', [
      { user_id: 2, store: 'google_play', status: 'approved' },
      { user_id: 2, store: 'google_play', status: 'approved' },
      { user_id: 3, store: 'app_store', status: 'approved' },
      { user_id: 1, store: 'app_store', status: 'rejected' },
    ]);
    expect(insights.proUsers()).toEqual({ total: 4, website: 2, google: 1, apple: 1 });
  });

  it('gives zeros without users', () => {
    const users = insights.users();
    expect(users).toMatchObject({ total: 0, pro: 0, verified: 0, developers: 0, signedIn: 0, signIn: [] });
    expect(users.growth).toEqual({ start: '2026-11-26', before: 0, counts: new Array(30).fill(0) });
  });
});

describe('sponsors', () => {
  const paid = { status: 0, package_name: 'web', created_at: '2026-12-10 00:00:00', expires_at: '2027-01-09T00:00:00.000Z' };

  it('separates active, expired, unpaid and canceled sponsorships and only counts paid ones as revenue', () => {
    insert('sponsor', [
      { ...paid, email: 'A@example.com', tier: 'gold', amount: 900 },
      { ...paid, email: 'a@example.com', tier: 'crystal', package_name: 'com.foxdebug.acodefree', public: 0, expires_at: '2026-12-26 00:00:00' },
      { ...paid, email: 'b@example.com', tier: 'crystal', created_at: '2026-10-01 00:00:00', expires_at: '2026-12-25 09:59:59' },
      { ...paid, email: 'c@example.com', tier: 'gold', amount: 1000, status: 1 },
      { ...paid, email: 'd@example.com', tier: 'gold', amount: 1000, status: 2, expires_at: null },
    ]);
    const result = insights.sponsors();
    expect(result).toMatchObject({
      active: 2,
      hidden: 1,
      expiring: 1,
      expired: 1,
      pending: 1,
      canceled: 1,
      total: 3,
      people: 2,
      returning: 1,
      revenue: 1100,
      estimated: 200,
      estimatedCount: 2,
      month: { count: 1000, previous: 0 },
    });
    expect(result.monthly.at(-1)).toEqual({ month: '2026-12', sponsors: 1000 });
    expect(result.monthly).toHaveLength(12);
    expect(result.tiers.find(({ name }) => name === 'crystal')).toEqual({ name: 'crystal', count: 2, amount: 200 });
    expect(result.stores).toEqual([
      { name: 'Website', count: 2, amount: 1000 },
      { name: 'Google Play', count: 1, amount: 100 },
    ]);
  });

  it('goes back to the first month with revenue', () => {
    insert('sponsor', [{ ...paid, email: 'a@example.com', tier: 'gold', created_at: '2024-11-05 00:00:00' }]);
    const { monthly } = insights.sponsors();
    expect(monthly).toHaveLength(26);
    expect(monthly[0]).toEqual({ month: '2024-11', sponsors: 1000 });
  });

  it('leaves out free purchases of testers, and does not take sponsors without an email for one person', () => {
    insert('sponsor', [
      { ...paid, email: '', tier: 'gold' },
      { ...paid, email: null, tier: 'gold' },
      { ...paid, email: 'a@example.com', tier: 'gold', order_id: 'appstore:Sandbox:1' },
    ]);
    expect(insights.sponsors()).toMatchObject({ total: 2, people: 2, returning: 0, revenue: 2000 });
  });

  it('never sends an email address', () => {
    insert('sponsor', [{ ...paid, email: 'private@example.com', tier: 'gold' }]);
    expect(JSON.stringify(insights.dashboard())).not.toContain('private@example.com');
  });
});

describe('revenue', () => {
  it('uses INR for orders in other currencies and leaves out unpaid and refunded ones', () => {
    const order = { plugin_id: 'a', amount: 100, currency: 'INR', provider: 'google_play', state: 0, created_at: '2026-12-01 00:00:00' };
    insert('plugin', [{ id: 'a', name: 'A', status: 1 }]);
    insert('purchase_order', [
      order,
      { ...order, amount: 2, currency: 'USD', provider: 'razorpay', order_id: 'r1' },
      { ...order, state: 1 },
      { ...order, state: 2 },
    ]);
    const razorpay = { product_type: 'plugin', amount_inr: 170, status: 'paid', created_at: '2026-12-01 00:00:00' };
    insert('razorpay_order', [
      { ...razorpay, razorpay_order_id: 'r1' },
      { ...razorpay, razorpay_order_id: 'r2', product_type: 'acode_pro', amount_inr: 370 },
      { ...razorpay, razorpay_order_id: 'r3', product_type: 'acode_pro', amount_inr: 370, status: 'refunded' },
    ]);
    const revenue = insights.revenue();
    expect(revenue).toMatchObject({ plugins: 170, googlePlay: 100, orders: 2, pro: 370, proOrders: 1 });
    expect(revenue.monthly.at(-1)).toEqual({ month: '2026-12', plugins: 170, googlePlay: 100, pro: 370, sponsors: 0 });
    expect(insights.plugins().bestSelling).toEqual([{ id: 'a', name: 'A', status: 1, amount: 270, count: 2 }]);
  });
});

describe('plugins and payouts', () => {
  it('counts plugins by status and downloads per day', () => {
    insert('plugin', [
      {
        id: 'a',
        name: 'A',
        status: 1,
        price: 50,
        downloads: 10,
        featured: 1,
        package_updated_at: '2026-12-20 00:00:00',
        created_at: '2024-01-01 00:00:00',
      },
      { id: 'b', name: 'B', status: 1, price: null, downloads: 30, created_at: '2025-01-01 00:00:00' },
      { id: 'c', name: 'C', status: 3, downloads: 5, created_at: '2026-12-24 00:00:00' },
    ]);
    insert('download', [
      { plugin_id: 'a', created_at: '2026-12-25 01:00:00' },
      { plugin_id: 'a', created_at: '2026-12-24 01:00:00' },
      { plugin_id: 'b', created_at: '2026-11-20 01:00:00' },
    ]);
    const result = insights.plugins();
    expect(result).toMatchObject({
      status: { pending: 0, approved: 2, rejected: 0, deleted: 1 },
      paid: 1,
      free: 1,
      featured: 1,
      updated: 1,
      stale: 1,
    });
    expect(result.downloads).toMatchObject({ total: 45, today: 1, month: { count: 2, previous: 1 } });
    expect(result.downloads.daily).toHaveLength(90);
    expect(result.downloads.daily.slice(-2).map(({ count }) => count)).toEqual([1, 1]);
    expect(result.trending.map(({ id, count }) => [id, count])).toEqual([['a', 2]]);
    expect(result.mostDownloaded.map(({ id }) => id)).toEqual(['b', 'a']);
  });

  it('counts and lists only written reviews, and votes apart from them', () => {
    insert('user', [{ id: 1, name: 'Ann' }]);
    insert('plugin', [{ id: 'a', name: 'A', status: 1 }]);
    const review = { plugin_id: 'a', user_id: 1, vote: 1, created_at: '2026-12-20 00:00:00' };
    insert('comment', [
      { ...review, comment: 'Great' },
      { ...review, comment: '' },
      { ...review, comment: ' \n\u00a0' },
      { ...review, comment: null },
      { ...review, comment: 'Broken', vote: -1, created_at: '2026-11-20 00:00:00' },
      { ...review, comment: 'A question', vote: 0 },
    ]);
    expect(insights.plugins()).toMatchObject({ reviews: { total: 3, month: { count: 2, previous: 1 } }, votes: { up: 4, down: 1 } });
    expect(insights.dashboard().recent.reviews.map(({ comment }) => comment)).toEqual(['A question', 'Great', 'Broken']);
  });

  it('adds up the balance of each developer before comparing it with the minimum payout', () => {
    insert('user_earnings', [
      { user_id: 1, amount: 600 },
      { user_id: 1, amount: 500 },
      { user_id: 2, amount: 900 },
      { user_id: 3, amount: 5000, payment_id: 1 },
    ]);
    expect(insights.payouts('1000')).toMatchObject({ waiting: { developers: 2, amount: 2000 }, due: { developers: 1, amount: 1100 } });
  });

  it('takes negative months off a balance, like the payout does', () => {
    insert('user_earnings', [
      { user_id: 1, amount: 1500 },
      { user_id: 1, amount: -700 },
      { user_id: 2, amount: 100 },
      { user_id: 2, amount: -300 },
    ]);
    const waiting = { developers: 1, amount: 800 };
    expect(insights.payouts('1000')).toMatchObject({ waiting, due: { developers: 0, amount: 0 } });
    expect(insights.payments().unpaid).toEqual(waiting);
  });
});
