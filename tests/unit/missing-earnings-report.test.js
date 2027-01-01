import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import loadWithDb from './fixtures/loadWithDb.cjs';

// The real run and calculation on a temporary database; only Google and the emails are replaced.
// The server adds an account with id 1 to a new database.
const ENV = {
  SALT: 'test',
  ADMIN_NAME: 'Dev',
  ADMIN_EMAIL: 'dev@example.com',
  ADMIN_GITHUB: 'dev',
  ADMIN_WEBSITE: 'https://example.com',
  ADMIN_PASSWORD: 'test',
};
const SOLD = 101;
const NOTHING_SOLD = 102;
// Google settles the order of 100 at 50, of which the developer gets 85%. The estimate without a report would be 70.
const SETTLED = [{ Description: 'GPA.1', 'Amount (Merchant Currency)': '50' }];
const OTHER = [{ Description: 'GPA.0', 'Amount (Merchant Currency)': '10' }];
let dir;
let db;
let connection;
let load;
let reports;
let sendEmail;

beforeEach(async () => {
  for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acode-missing-report-'));
  const file = path.join(dir, 'test.sqlite3');
  reports = { '2025-9': OTHER, '2025-10': SETTLED, '2025-11': OTHER };
  sendEmail = vi.fn().mockResolvedValue();
  ({ db: connection, load } = loadWithDb(file, {
    'lib/gapis.js': async () => {},
    // As the real one: a report that is not published is an empty array with `missing`.
    'lib/downloadGr.js': async (year, month) => {
      const rows = reports[`${year}-${month}`];
      return rows ? [...rows] : Object.assign([], { missing: true });
    },
    'lib/sendEmail.js': (...args) => sendEmail(...args),
  }));
  for (const name of ['user', 'plugin', 'comment', 'purchaseOrder', 'razorpayOrder', 'payment', 'paymentMethod']) load(`entities/${name}.js`);
  load('lib/recalculateEarnings.js');
  await new Promise((resolve) => setTimeout(resolve, 50));
  db = new Database(file);
  db.pragma('foreign_keys = OFF');
  for (const id of [SOLD, NOTHING_SOLD]) {
    db.prepare("INSERT INTO user (id, name, email, password, created_at) VALUES (?, 'Dev', ?, 'x', '2025-01-01')").run(id, `dev${id}@example.com`);
    db.prepare("INSERT INTO plugin (id, sku, name, version, user_id, created_at) VALUES (?, ?, 'P', '1.0.0', ?, '2025-01-01')").run(
      `p${id}`,
      `s${id}`,
      id,
    );
  }
  db.prepare("INSERT INTO payment_method (user_id, type, paypal_email, is_default) VALUES (?, 'paypal', 'dev@example.com', 1)").run(SOLD);
  db.prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES ('payment_threshold', '1')").run();
  // Shows that the downloads of the month are still stored, which a recalculation needs.
  db.prepare(
    `INSERT INTO download (plugin_id, created_at, package_name, client_ip, device_id) VALUES ('p${SOLD}', '2025-09-30 12:00:00', 'com.foxdebug.acodefree', '127.0.0.1', 'device')`,
  ).run();
  order('GPA.1');
});
afterEach(() => {
  db.close();
  connection.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function order(id, { provider = 'google_play', state = 0, at = '2025-10-10 10:00:00' } = {}) {
  db.prepare(
    `INSERT INTO purchase_order (package, amount, plugin_id, order_id, token, state, provider, created_at)
     VALUES ('com.foxdebug.acodefree', 100, 'p${SOLD}', ?, ?, ?, ?, ?)`,
  ).run(id, `token ${id}`, state, provider, at);
}
const run = (year, month) => load('lib/updateEarnings.js')(year, month);
const saved = (month = 9) => db.prepare('SELECT user_id, amount FROM user_earnings WHERE year = 2025 AND month = ? ORDER BY user_id').all(month);
const holds = () => db.prepare("SELECT key FROM app_config WHERE key GLOB 'earnings-hold:*' ORDER BY key").pluck().all();
const hold = (id) => `earnings-hold:${id}:2025:9:EARNINGS_RUN_FAILED`;
const payouts = () => db.prepare('SELECT user_id, amount FROM payment').all();
const orderAmount = () => db.prepare("SELECT amount FROM purchase_order WHERE order_id = 'GPA.1'").pluck().get();

it.each([
  ['of the month is missing', { '2025-10': undefined }, '2025-10'],
  ['of the month is empty', { '2025-10': [] }, '2025-10'],
  ['of the month before is missing', { '2025-9': undefined }, '2025-09'],
  ['of both months is missing', { '2025-9': undefined, '2025-10': undefined }, '2025-10 and 2025-09'],
])('holds the month if the report %s, until it is run again with the report', async (_name, change, named) => {
  const published = reports;
  reports = { ...published, ...change };
  const { message } = await run(2025, 9).catch((error) => error);
  expect(message).toContain(
    `2025-10 has Google Play sales, but Google's earnings report of ${named} is missing or empty. The month is not saved for 2 developers`,
  );
  expect(message).toContain('node server/lib/updateEarnings 2025 9');
  expect(saved()).toEqual([]);
  expect(payouts()).toEqual([]);
  expect(orderAmount()).toBe(100);
  expect(holds()).toEqual([hold(SOLD), hold(NOTHING_SOLD)]);

  reports = published;
  await run(2025, 9);
  expect(saved()).toEqual([
    { user_id: SOLD, amount: 42.5 },
    { user_id: NOTHING_SOLD, amount: 0 },
  ]);
  expect(holds()).toEqual([]);
  expect(payouts()).toEqual([{ user_id: SOLD, amount: 42.5 }]);
});

it('emails the admin and pays nobody in the next month without the held one', async () => {
  reports['2025-10'] = undefined;
  const updateEarnings = load('lib/updateEarnings.js');
  await expect(load('crons/updateEarnings.js')(updateEarnings.begin(2025, 9))).rejects.toThrow('earnings report of 2025-10 is missing');
  expect(sendEmail).toHaveBeenCalledOnce();
  expect(sendEmail.mock.calls[0][2]).toBe('Monthly cron job failed');
  expect(sendEmail.mock.calls[0][3]).toMatch(/earnings report of 2025-10 is missing.*2 developers/);

  reports['2025-10'] = SETTLED;
  order('GPA.0', { at: '2025-11-10 10:00:00' });
  const { message } = await run(2025, 10).catch((error) => error);
  expect(message).toContain(`holds for users: ${SOLD}, ${NOTHING_SOLD}. Review held users`);
  // Once, not for every developer.
  expect(message.match(/under review for 2025-10/g)).toHaveLength(1);
  expect(saved(10)).toHaveLength(2);
  expect(payouts()).toEqual([]);
});

it('can be recalculated for one developer once the report is published', async () => {
  reports['2025-10'] = undefined;
  await expect(run(2025, 9)).rejects.toThrow('missing or empty');
  const recalculate = load('lib/recalculateEarnings.js');
  await expect(recalculate(SOLD, 2025, 9)).rejects.toMatchObject({ statusCode: 409 });
  expect(holds()).toContain(hold(SOLD));

  reports['2025-10'] = SETTLED;
  await expect(recalculate(SOLD, 2025, 9)).resolves.toEqual({ earnings: 42.5, remainingCodes: [] });
  expect(holds()).toEqual([hold(NOTHING_SOLD)]);
});

it('keeps what was saved when a month that is run again has no report', async () => {
  await run(2025, 9);
  reports['2025-10'] = undefined;
  await expect(run(2025, 9)).rejects.toThrow('missing or empty');
  expect(saved()[0].amount).toBe(42.5);
  expect(holds()).toEqual([]);
});

it('needs no report for a month without Google Play sales', async () => {
  reports = {};
  db.prepare('DELETE FROM purchase_order').run();
  order('pending', { state: 2 });
  order('canceled', { state: 1 });
  order('razorpay', { provider: 'razorpay' });
  order('before', { at: '2025-09-30 23:59:59' });
  order('after', { at: '2025-11-01 00:00:00' });
  await run(2025, 9);
  expect(saved().map((row) => row.user_id)).toEqual([SOLD, NOTHING_SOLD]);
  expect(holds()).toEqual([]);
});

it('accepts an empty report of the month before only if that month had no sales', async () => {
  reports['2025-9'] = [];
  await run(2025, 9);
  expect(saved()[0]).toEqual({ user_id: SOLD, amount: 42.5 });

  order('september', { at: '2025-09-20 10:00:00' });
  await expect(run(2025, 9)).rejects.toThrow('earnings report of 2025-09 is missing or empty');
});
