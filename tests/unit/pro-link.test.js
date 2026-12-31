import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';
import loadWithDb from './fixtures/loadWithDb.cjs';

const { parseOrderId } = require('../../shared/proLink');

const PDF = Buffer.from('%PDF-1.7\n1 0 obj << >> endobj');
const APPLE = { store: 'app_store', orderId: 'MK5L2XWXYZ' };
const GOOGLE = { store: 'google_play', orderId: 'GPA.1234-5678-9012-34567' };

let dir;
let db;
let load;
let server;
let origin;
let sendEmail;
let findProOrder;
let ProLinkError;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acode-pro-link-'));
  sendEmail = vi.fn(async () => {});
  findProOrder = vi.fn(async (_store, orderId) => ({ purchaseId: orderId, purchasedAt: '2026-01-02T03:04:05.000Z' }));
  const pass = (_req, _res, next) => next();
  ({ db, load } = loadWithDb(path.join(dir, 'test.sqlite3'), {
    'lib/sendEmail.js': sendEmail,
    'lib/proStoreOrder.js': { findProOrder: (...args) => findProOrder(...args) },
    'lib/rateLimits.js': new Proxy({}, { get: () => pass }),
    // The admin route needs far more than these tests.
    'apis/plugin.js': { approvePlugin() {}, hidePlugin() {}, escapeHtml: String },
  }));
  db.pragma('foreign_keys = ON');
  Object.assign(process.env, { ADMIN_EMAIL: 'admin@example.com', ADMIN_NAME: 'Admin', ADMIN_PASSWORD: 'x' });
  load('entities/user.js');
  ({ ProLinkError } = load('entities/proLinkRequest.js'));
  load('entities/login.js');
  await vi.waitFor(() => expect(db.prepare("SELECT COUNT(*) FROM user WHERE role = 'admin'").pluck().get()).toBe(1));
  db.exec(`INSERT INTO user (id, name, email, password) VALUES (50, 'Ann', 'ann@example.com', ''), (51, 'Bob', 'bob@example.com', '');
    INSERT INTO login (user_id, token, type, expired_at) SELECT id, 'admin', 'web', '2999-01-01' FROM user WHERE role = 'admin';
    INSERT INTO login (user_id, token, type, expired_at) VALUES (50, 'ann', 'web', '2999-01-01'), (51, 'bob', 'web', '2999-01-01'),
      (50, 'ann-app', 'app', '2999-01-01')`);

  const app = express();
  app.use(require('cookie-parser')(), require('express-fileupload')(), express.json());
  app.use('/api/pro-link', load('apis/proLink.js'));
  app.use('/api/admin', load('apis/admin.js'));
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const user = (id) => db.prepare('SELECT acode_pro, pro_purchase_token, pro_purchased_at FROM user WHERE id = ?').get(id);
const onlyId = () => db.prepare('SELECT id FROM pro_link_request').pluck().get();

async function call(token, route, { method = 'GET', json, body } = {}) {
  const res = await fetch(`${origin}/api${route}`, {
    method,
    headers: { cookie: `token=${token}`, ...(json && { 'content-type': 'application/json' }) },
    body: json ? JSON.stringify(json) : body,
  });
  return { status: res.status, headers: res.headers, data: await res.json().catch(() => null) };
}

function ask(token, { store, orderId, receipt = PDF } = {}) {
  const body = new FormData();
  if (store) body.append('store', store);
  if (orderId) body.append('orderId', orderId);
  if (receipt) body.append('receipt', new Blob([receipt]), 'receipt');
  return call(token, '/pro-link', { method: 'POST', body });
}

const decide = (id, json, token = 'admin') => call(token, `/admin/pro-links/${id}`, { method: 'PUT', json });

it('reads order ids as the stores write them', () => {
  expect(parseOrderId('google_play', ' gpa.1234-5678-9012-34567 ')).toBe(GOOGLE.orderId);
  expect(parseOrderId('app_store', 'mk5l 2xwxyz')).toBe(APPLE.orderId);
  for (const [store, text] of [
    ['google_play', APPLE.orderId],
    ['app_store', GOOGLE.orderId],
    ['app_store', ''],
    ['app_store', undefined],
    ['toString', 'MK5L2XWXYZ'],
  ]) {
    expect(parseOrderId(store, text)).toBeNull();
  }
});

it('needs a website session, and an admin to review', async () => {
  expect((await ask('nobody', APPLE)).status).toBe(401);
  expect((await ask('ann-app', APPLE)).status).toBe(401);
  await ask('ann', APPLE);
  for (const token of ['nobody', 'ann', 'bob']) {
    expect((await call(token, '/admin/pro-links')).status).toBe(401);
    expect((await call(token, `/admin/pro-links/${onlyId()}/receipt`)).status).toBe(401);
    expect((await decide(onlyId(), { status: 'approved' }, token)).status).toBe(401);
  }
  expect(user(50).acode_pro).toBe(0);
});

it('refuses what is missing or wrong, and stores nothing', async () => {
  const large = Buffer.concat([PDF, Buffer.alloc(5 * 1024 * 1024)]);
  for (const [request, status, error] of [
    [{ orderId: APPLE.orderId }, 400, 'where you bought Pro'],
    [{ ...GOOGLE, store: 'app_store' }, 400, 'App Store order ID'],
    [{ ...APPLE, receipt: null }, 400, 'attach your receipt'],
    [{ ...APPLE, receipt: '<svg xmlns="http://www.w3.org/2000/svg"/>' }, 400, 'PNG, JPEG or WebP'],
    [{ ...APPLE, receipt: Buffer.from('\x89PNG broken', 'latin1') }, 400, 'PNG, JPEG or WebP'],
    [{ ...APPLE, receipt: large }, 413, 'up to 5 MB'],
  ]) {
    const answer = await ask('ann', request);
    expect(answer.status).toBe(status);
    expect(answer.data.error).toContain(error);
  }
  expect(onlyId()).toBeUndefined();
  expect(findProOrder).not.toHaveBeenCalled();
  expect(sendEmail).not.toHaveBeenCalled();
});

it('saves nothing that the store does not confirm', async () => {
  findProOrder.mockRejectedValueOnce(new ProLinkError(400, 'App Store has no such order'));
  expect(await ask('ann', APPLE)).toMatchObject({ status: 400, data: { error: 'App Store has no such order' } });
  findProOrder.mockRejectedValueOnce(new ProLinkError(503, 'Please try again later'));
  expect((await ask('ann', APPLE)).status).toBe(503);
  expect(onlyId()).toBeUndefined();
  expect(sendEmail).not.toHaveBeenCalled();
});

it('asks the store again before it adds Pro', async () => {
  await ask('ann', APPLE);
  findProOrder.mockRejectedValueOnce(new ProLinkError(400, 'This order was refunded'));
  expect(await decide(onlyId(), { status: 'approved' })).toMatchObject({ status: 400, data: { error: 'This order was refunded' } });
  expect(user(50).acode_pro).toBe(0);
  expect((await call('admin', '/admin/pro-links')).data.pending).toBe(1);
});

it('adds Pro once an admin approves, as settings sync checks it and without a payment', async () => {
  const sent = await ask('ann', GOOGLE);
  expect(sent.status).toBe(201);
  expect(sent.data.request).toMatchObject({ ...GOOGLE, status: 'pending' });
  await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledOnce());
  expect(sendEmail.mock.calls[0][0]).toBe('admin@example.com');
  expect((await ask('ann', APPLE)).status).toBe(409);
  expect(user(50).acode_pro).toBe(0);

  const { data } = await call('admin', '/admin/pro-links');
  expect(data).toMatchObject({
    pending: 1,
    requests: [{ user_email: 'ann@example.com', order_id: GOOGLE.orderId, purchased_at: '2026-01-02T03:04:05.000Z' }],
  });
  expect(data.requests[0]).not.toHaveProperty('receipt');

  expect((await decide(data.requests[0].id, { status: 'approved' })).status).toBe(200);
  // With a payment id or a date, the website would offer a refund through Razorpay.
  expect(user(50)).toEqual({ acode_pro: 1, pro_purchase_token: null, pro_purchased_at: null });
  expect(sendEmail).toHaveBeenLastCalledWith('ann@example.com', 'Ann', 'Acode Pro is now on your account', expect.stringContaining(GOOGLE.orderId));
  expect((await ask('ann', APPLE)).data.error).toContain('already has Acode Pro');
  expect((await decide(data.requests[0].id, { status: 'approved' })).status).toBe(409);
});

it('refuses an order that another account has, waiting or linked, until it is free again', async () => {
  await ask('ann', APPLE);
  const taken = { status: 409, data: { error: expect.stringContaining('Another Acode account') } };
  findProOrder.mockClear();
  expect(await ask('bob', { ...APPLE, orderId: APPLE.orderId.toLowerCase() })).toMatchObject(taken);
  // Known already, so the store isn't asked.
  expect(findProOrder).not.toHaveBeenCalled();

  await decide(onlyId(), { status: 'approved' });
  expect(await ask('bob', APPLE)).toMatchObject(taken);
  // The same purchase can have another order id.
  findProOrder.mockResolvedValueOnce({ purchaseId: APPLE.orderId, purchasedAt: '2026-01-02T03:04:05.000Z' });
  expect(await ask('bob', { ...APPLE, orderId: 'MK5L2XWXY2' })).toMatchObject(taken);

  await decide(onlyId(), { status: 'removed', reason: 'Bought by Bob' });
  expect((await ask('bob', APPLE)).status).toBe(201);
});

it('gives an order to one account when two ask at the same time', async () => {
  const waiting = [];
  findProOrder.mockImplementation(
    (_store, purchaseId) => new Promise((resolve) => waiting.push(() => resolve({ purchaseId, purchasedAt: '2026-01-02' }))),
  );
  const answers = Promise.all([ask('ann', APPLE), ask('bob', APPLE)]);
  await vi.waitFor(() => expect(waiting).toHaveLength(2));
  for (const answer of waiting) answer();
  expect((await answers).map(({ status }) => status).sort()).toEqual([201, 409]);
  expect(db.prepare('SELECT COUNT(*) FROM pro_link_request').pluck().get()).toBe(1);
});

it('tells why a request was rejected and lets the person try again', async () => {
  await ask('ann', APPLE);
  expect((await decide(onlyId(), { status: 'rejected', reason: ' ' })).status).toBe(400);
  expect((await decide(onlyId(), { status: 'rejected', reason: 'No <b>date</b>' })).status).toBe(200);
  expect(sendEmail.mock.lastCall[3]).toContain('No &lt;b&gt;date&lt;/b&gt;');
  expect((await call('ann', '/pro-link')).data.request).toMatchObject({ status: 'rejected', reason: 'No <b>date</b>' });
  expect((await ask('ann', APPLE)).status).toBe(201);
});

it('takes Pro away after a refund in the store, but not if it was also paid for on the website', async () => {
  await ask('ann', APPLE);
  await ask('bob', GOOGLE);
  const [ann, bob] = (await call('admin', '/admin/pro-links')).data.requests;
  expect((await decide(ann.id, { status: 'removed', reason: 'Too early' })).status).toBe(409);
  for (const { id } of [ann, bob]) await decide(id, { status: 'approved' });
  db.prepare("UPDATE user SET pro_purchase_token = 'pay_1' WHERE id = 51").run();
  expect((await decide(ann.id, { status: 'rejected', reason: 'Refunded' })).status).toBe(409);
  for (const { id } of [ann, bob]) expect((await decide(id, { status: 'removed', reason: 'Refunded' })).status).toBe(200);
  expect((await call('ann', '/pro-link')).data.request).toMatchObject({ status: 'removed', reason: 'Refunded' });
  expect([user(50).acode_pro, user(51).acode_pro]).toEqual([0, 1]);
  expect(sendEmail).toHaveBeenCalledWith('ann@example.com', 'Ann', 'Acode Pro was removed from your account', expect.stringContaining('Refunded'));
});

it('can be withdrawn until it is reviewed', async () => {
  await ask('ann', APPLE);
  expect((await call('ann', '/pro-link', { method: 'DELETE' })).data).toEqual({ request: null });
  expect(onlyId()).toBeUndefined();
  await ask('ann', APPLE);
  await decide(onlyId(), { status: 'approved' });
  expect((await call('ann', '/pro-link', { method: 'DELETE' })).status).toBe(409);
});

it('never approves another request than the one that the admin saw', async () => {
  const swap = async () => {
    await call('ann', '/pro-link', { method: 'DELETE' });
    expect((await ask('ann', GOOGLE)).status).toBe(201);
  };
  await ask('ann', APPLE);
  const seen = onlyId();
  await swap();
  expect((await decide(seen, { status: 'approved' })).status).toBe(404);

  // Also while the store is asked again.
  await call('ann', '/pro-link', { method: 'DELETE' });
  await ask('ann', APPLE);
  findProOrder.mockImplementationOnce(async () => {
    await swap();
  });
  expect((await decide(onlyId(), { status: 'approved' })).status).toBe(404);
  expect(user(50).acode_pro).toBeFalsy();
  expect((await call('ann', '/pro-link')).data.request).toMatchObject({ orderId: GOOGLE.orderId, status: 'pending' });
});

it('shows receipts to admins without running anything in them, and images without their metadata', async () => {
  await ask('ann', APPLE);
  const photo = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#fff' } })
    .withExif({ IFD0: { Copyright: 'secret place' } })
    .jpeg()
    .toBuffer();
  await ask('bob', { ...GOOGLE, receipt: photo });
  const [pdf, image] = (await call('admin', '/admin/pro-links')).data.requests;
  const open = (id) => fetch(`${origin}/api/admin/pro-links/${id}/receipt`, { headers: { cookie: 'token=admin' } });

  const file = await open(pdf.id);
  expect(file.headers.get('content-disposition')).toMatch(/^attachment/);
  expect(Buffer.from(await file.arrayBuffer())).toEqual(PDF);

  const picture = await open(image.id);
  expect(picture.headers.get('content-type')).toBe('image/webp');
  expect(picture.headers.get('content-security-policy')).toContain('sandbox');
  expect(picture.headers.get('cache-control')).toContain('no-store');
  const metadata = await sharp(Buffer.from(await picture.arrayBuffer())).metadata();
  expect(metadata).toMatchObject({ format: 'webp', width: 1600 });
  expect(metadata.exif).toBeUndefined();
});

it('deletes receipts 30 days after the decision and keeps the order id', async () => {
  const ProLinkRequest = load('entities/proLinkRequest.js');
  await ask('ann', APPLE);
  await ask('bob', GOOGLE);
  const [ann, bob] = (await call('admin', '/admin/pro-links')).data.requests;
  await decide(ann.id, { status: 'approved' });
  db.exec("UPDATE pro_link_request SET created_at = datetime('now', '-90 days')");
  expect(ProLinkRequest.deleteOldReceipts()).toBe(0);
  db.exec("UPDATE pro_link_request SET decided_at = datetime('now', '-31 days') WHERE status = 'approved'");
  expect(ProLinkRequest.deleteOldReceipts()).toBe(1);
  expect((await call('admin', `/admin/pro-links/${ann.id}/receipt`)).status).toBe(404);
  // Still waiting, so it is needed.
  expect((await call('admin', `/admin/pro-links/${bob.id}/receipt`)).status).toBe(200);
  expect(ProLinkRequest.list('approved')).toMatchObject([{ order_id: APPLE.orderId, receipt_type: null }]);

  // Otherwise the 30 days would start again.
  await decide(bob.id, { status: 'approved' });
  await decide(bob.id, { status: 'removed', reason: 'Refunded' });
  expect((await call('admin', `/admin/pro-links/${bob.id}/receipt`)).status).toBe(404);
});

it('finds every request for admins, in pages and by email, name or order id', async () => {
  const add = db.prepare(`INSERT INTO pro_link_request (user_id, store, order_id, purchase_id, purchased_at, status, decided_at)
    VALUES (?, 'google_play', ?, ?, '2026-01-02', 'approved', current_timestamp)`);
  for (let i = 0; i < 25; i += 1) add.run(i ? 51 : 50, `GPA.${100 + i}`, `GPA.${100 + i}`);
  const find = async (query) => (await call('admin', `/admin/pro-links?status=approved&${query}`)).data;
  const first = await find('');
  expect([first.pages, first.requests.length, (await find('page=2')).requests.length]).toEqual([2, 20, 5]);
  for (const search of ['ANN@example', 'ann', 'gpa.100']) {
    expect(await find(`search=${search}`)).toMatchObject({ pages: 1, requests: [{ order_id: 'GPA.100' }] });
  }
  expect(await find('search=%25')).toMatchObject({ pages: 0, requests: [] });
});

it('keeps the address out of the log if an email is refused', async () => {
  const { notifyRequester } = load('lib/proLink.js');
  const print = vi.spyOn(console, 'error').mockImplementation(() => {});
  sendEmail.mockRejectedValue(
    Object.assign(new Error('550 <ann@example.com>'), { code: 'EENVELOPE', responseCode: 550, rejected: ['ann@example.com'] }),
  );
  notifyRequester({ user_name: 'Ann', user_email: 'ann@example.com', store: 'app_store', order_id: 'X' }, 'removed', 'Refunded');
  await vi.waitFor(() => expect(print).toHaveBeenCalled());
  expect(print.mock.calls).toEqual([
    [expect.stringMatching(/Email not sent {2}subject="Acode Pro was removed from your account" error="EENVELOPE 550"$/)],
  ]);
  print.mockRestore();
});
