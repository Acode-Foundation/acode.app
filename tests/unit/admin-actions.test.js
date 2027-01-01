import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import express from 'express';
import moment from 'moment';

// The real routes of server/apis/admin.js, with stand-ins for everything they load.
let entities;
let emails;
let sendEmail;
let server;
let db;

const STATUSES = ['none', 'paid', 'initiated'];
const table = (rows, extra = {}) => ({
  ID: 'id',
  STATUS: 'status',
  get: vi.fn(async ([, id]) => rows.filter((row) => row.id === Number(id)).map((row) => ({ ...row }))),
  update: vi.fn(async () => {}),
  delete: vi.fn(async () => {}),
  ...extra,
});

beforeEach(async () => {
  db = new Database(':memory:');
  db.exec(`CREATE TABLE purchase_order (order_id TEXT, provider TEXT, state TEXT, created_at TEXT);
    CREATE TABLE razorpay_order (razorpay_order_id TEXT, status TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE payment (id INTEGER PRIMARY KEY, status INTEGER);
    INSERT INTO payment VALUES (5, 2);`);
  emails = vi.fn();
  sendEmail = vi.fn(async () => {});
  const payout = { id: 5, user_id: 7, date_from: '2026-09-01', date_to: '2026-11-30' };
  entities = {
    User: table(
      [
        { id: 7, name: 'Ann', email: 'ann@example.com', role: 'user' },
        { id: 1, name: 'Boss', email: 'boss@example.com', role: 'admin' },
        { id: 9, name: 'Gone', email: 'gone@example.com', role: 'deleted' },
      ],
      { getUsersByFilter: vi.fn(async () => [1, 2, 3].map((id) => ({ name: `User ${id}`, email: `${id}@example.com` }))) },
    ),
    Payment: table([], {
      STATUS_PAID: 1,
      statusInt: (status) => STATUSES.indexOf(status),
      get: async ([, id]) =>
        db
          .prepare('SELECT status FROM payment WHERE id = ?')
          .all(id)
          .map(({ status }) => ({ ...payout, status: STATUSES[status] })),
    }),
  };
  const source = fs.readFileSync('server/apis/admin.js', 'utf8');
  const dependencies = Object.fromEntries([...source.matchAll(/require\('([^']+)'\)/g)].map(([, name]) => [name, {}]));
  Object.assign(dependencies, {
    'node:path': path,
    express,
    moment,
    '../lib/log': () => ({ info: vi.fn(), error: vi.fn() }),
    '../lib/helpers': { getWebLoggedInUser: async () => ({ id: 1, isAdmin: true }) },
    '../lib/adminInsights': { createInsights: () => ({}) },
    '../lib/adminSync': { createSyncInsights: () => ({}) },
    '../lib/adminCron': { createCronInsights: () => ({ summary: async () => ({ section: 'cron' }) }) },
    '../lib/adminBackups': { createBackupInsights: () => ({ summary: async () => ({ section: 'backups' }) }) },
    '../lib/adminHealth': { createHealth: () => ({ summary: async () => ({ section: 'health' }) }) },
    '../lib/storage': { createStorage: () => ({}) },
    '../lib/settingsDocument': { LIMITS: {} },
    '../lib/sendEmail': sendEmail,
    '../lib/notifyByEmail': emails,
    './plugin': { escapeHtml: (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') },
    // Only the orders by provider and the payouts are in a database.
    '../entities/entity': { execSql: async (sql, values) => (/'-29 days'|UPDATE payment/.test(sql) ? db.prepare(sql).all(...values) : []) },
    '../entities/purchaseOrder': { STATE_PURCHASED: 0, STATE_CANCELED: 1 },
    '../entities/razorpayOrder': { STATUS_PAID: 'paid', STATUS_FAILED: 'failed', STATUS_CANCELLED: 'cancelled', STATUS_REFUNDED: 'refunded' },
    '../lib/adminDashboardContract': { createDashboardAnalytics: (analytics) => analytics },
    '../entities/user': entities.User,
    '../entities/payment': entities.Payment,
  });
  const module = { exports: {} };
  vm.runInNewContext(source, { __dirname: path.resolve('server/apis'), module, require: (name) => dependencies[name] });
  const app = express();
  app.use(express.json());
  app.use('/', module.exports);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
});
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
});

const send = async (method, url, body) => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

it('answers for the tabs about the server, and for no unknown one', async () => {
  for (const section of ['cron', 'backups', 'health']) {
    expect(await send('GET', `/insights/${section}`)).toEqual({ status: 200, body: { section } });
  }
  expect((await send('GET', '/insights/server')).status).toBe(404);
});

it('emails the months of a payout, and only once', async () => {
  expect(await send('PATCH', '/payment', { id: 5, status: 'paid' })).toMatchObject({ status: 200, body: { status: 'paid' } });
  expect(emails).toHaveBeenCalledExactlyOnceWith('ann@example.com', 'Ann', 'Payment Sent', 'Your payment for 09-2026 to 11-2026 has been sent.');
  await send('PATCH', '/payment', { id: 5, status: 'paid' });
  expect(emails).toHaveBeenCalledOnce();
  // Two admins at the same time.
  await send('PATCH', '/payment', { id: 5, status: 'initiated' });
  const answers = await Promise.all([1, 2].map(() => send('PATCH', '/payment', { id: 5, status: 'paid' })));
  expect(answers.map(({ body }) => body.status)).toEqual(['paid', 'paid']);
  expect(emails).toHaveBeenCalledTimes(2);
  expect((await send('PATCH', '/payment', { id: 6, status: 'paid' })).status).toBe(404);
});

it('deletes neither admins nor accounts that are deleted already', async () => {
  for (const id of [1, 9]) expect((await send('DELETE', `/user/${id}`)).status).toBe(400);
  expect(entities.User.delete).not.toHaveBeenCalled();
  expect((await send('DELETE', '/user/7')).status).toBe(200);
  expect(entities.User.delete).toHaveBeenCalledOnce();
});

it('counts an order of the last 30 days once, also if the checkout was first opened before', async () => {
  const ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
  const order = db.prepare('INSERT INTO razorpay_order VALUES (?, ?, ?, ?)');
  order.run('late', 'paid', ago(34), ago(6));
  order.run('old', 'paid', ago(90), ago(90));
  order.run('failed', 'failed', ago(3), ago(3));
  const purchase = db.prepare('INSERT INTO purchase_order VALUES (?, ?, ?, ?)');
  purchase.run('late', 'razorpay', '0', ago(6));
  purchase.run('GPA.1', 'google_play', '0', ago(2));
  const { providerStatus } = (await send('GET', '/analytics')).body;
  expect(providerStatus.sort((a, b) => a.provider.localeCompare(b.provider) || a.status.localeCompare(b.status))).toEqual([
    { provider: 'google_play', status: 'Successful', count: 1 },
    { provider: 'razorpay', status: 'Failed', count: 1 },
    { provider: 'razorpay', status: 'Successful', count: 1 },
  ]);
});

describe('mailings', () => {
  const mail = (message) => send('POST', '/send-email', { filter: 'all', subject: 'Hi', message });

  it('keeps the lines of a plain text and leaves HTML as it is', async () => {
    expect((await mail('One\nif a < b')).body).toEqual({ sent: 3, failed: 0 });
    expect(sendEmail.mock.calls[0]).toEqual(['1@example.com', 'User 1', 'Hi', 'One<br>if a &lt; b']);
    await mail('<p>One</p>\n<p>Two</p>');
    expect(sendEmail.mock.calls.at(-1)[3]).toBe('<p>One</p>\n<p>Two</p>');
    await mail('Run <code>npm i</code>');
    expect(sendEmail.mock.calls.at(-1)[3]).toBe('Run <code>npm i</code>');
    await mail('The <code> tag & more');
    expect(sendEmail.mock.calls.at(-1)[3]).toBe('The &lt;code&gt; tag &amp; more');
  });

  it('goes on after an address that is refused and says how many failed', async () => {
    sendEmail.mockRejectedValueOnce(new Error('Refused'));
    expect(await mail('Hello')).toEqual({ status: 200, body: { sent: 2, failed: 1 } });
  });

  it('stops when nothing can be sent', async () => {
    entities.User.getUsersByFilter.mockResolvedValue(Array.from({ length: 50 }, (_, id) => ({ name: 'A', email: `${id}@example.com` })));
    sendEmail.mockRejectedValue(new Error('No connection'));
    expect(await mail('Hello')).toEqual({ status: 502, body: { error: 'No email could be sent' } });
    expect(sendEmail).toHaveBeenCalledTimes(10);
  });
});
