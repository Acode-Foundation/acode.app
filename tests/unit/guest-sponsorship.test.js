import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express from 'express';
import sharp from 'sharp';
import serverCopy from './fixtures/serverCopy.cjs';

// The real routes and entities in a temporary copy of the server. Only Razorpay, exchange rates and emails are fake.
const FORM = { tier: 'gold', name: 'Guest Company', email: 'guest@example.com', website: 'example.com' };
const OLD = '2020-01-01 00:00:00';
let copy;
let load;
let db;
let server;
let logo;
let orders;
const sendEmail = vi.fn(async () => {});

beforeAll(async () => {
  for (const [key, value] of Object.entries({
    ADMIN_NAME: 'Admin',
    ADMIN_EMAIL: 'admin@example.com',
    ADMIN_PASSWORD: 'test-only',
    PG_KEY_ID: 'key',
    PG_KEY_SECRET: 'secret',
    PG_WEBHOOK_SECRET: '',
  })) {
    vi.stubEnv(key, value);
  }
  vi.spyOn(console, 'log').mockImplementation(() => {});
  copy = serverCopy();
  const require = createRequire(path.join(copy.root, 'server/main.js'));
  load = (name) => require(path.join(copy.root, 'server', name));
  const stub = (name, exports) => {
    const file = path.join(copy.root, 'server', name);
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
  };
  stub('lib/sendEmail.js', sendEmail);
  stub('lib/exchangeRates.js', { convertPrice: async (amount) => ({ amount, currency: 'INR', symbol: '₹', rate: 1 }) });
  stub('lib/razorpay.js', () => ({
    orders: {
      create: async (order) => {
        const created = { ...order, id: `order_${orders.size + 1}_${crypto.randomUUID()}`, status: 'created' };
        orders.set(created.id, created);
        return created;
      },
      fetch: async (id) => orders.get(id),
      fetchPayments: async (id) => ({ items: [{ id: `pay_${id}`, status: orders.get(id).status === 'paid' ? 'captured' : 'failed' }] }),
    },
  }));
  const unlimited = (_req, _res, next) => next();
  stub('lib/rateLimits.js', { sponsorOrderLimiter: unlimited, sponsorVerifyLimiter: unlimited });
  db = load('lib/db.js');
  for (const name of ['user', 'plugin', 'login', 'sponsor', 'razorpayOrder', 'purchaseOrder']) load(`entities/${name}.js`);
  load('migrations/021_sponsor_purchase_integrity.js').up(db);

  const app = express();
  app.use(cookieParser(), express.json({ limit: '50mb' }));
  app.use('/api/razorpay', load('apis/razorpay.js'));
  server = app.listen(0);
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#3499fe' } })
    .png()
    .toBuffer();
  logo = `data:image/png;base64,${png.toString('base64')}`;
});

beforeEach(() => {
  orders = new Map();
  sendEmail.mockClear();
  db.exec("DELETE FROM sponsor; DELETE FROM razorpay_order; DELETE FROM login; DELETE FROM user WHERE email LIKE '%@account.test'");
  for (const id of [101, 102]) {
    db.prepare('INSERT INTO user (id, name, email, password) VALUES (?, ?, ?, ?)').run(id, `User ${id}`, `${id}@account.test`, 'x');
    db.prepare("INSERT INTO login (user_id, token, expired_at) VALUES (?, ?, '2999-01-01')").run(id, `token-${id}`);
  }
});

afterAll(() => {
  server?.close();
  db?.close();
  copy?.remove();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function post(url, body, userId) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/razorpay/${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(userId && { Cookie: `token=token-${userId}` }) },
    body: JSON.stringify(body),
  });
  return { status: res.status, ...(await res.json()) };
}

const create = (form, userId) => post('create-sponsor-order', { ...FORM, ...form }, userId);
const event = (name, orderId) =>
  post('webhook', {
    event: name,
    payload: {
      payment: { entity: { id: `pay_${orderId}`, order_id: orderId } },
      order: { entity: { id: orderId } },
      refund: { entity: { payment_id: `pay_${orderId}` } },
    },
  });
const sponsor = (orderId) => db.prepare('SELECT * FROM sponsor WHERE order_id = ?').get(orderId);
const order = (orderId) => db.prepare('SELECT * FROM razorpay_order WHERE razorpay_order_id = ?').get(orderId);
const logos = () => (fs.existsSync(path.join(copy.root, 'data/sponsors')) ? fs.readdirSync(path.join(copy.root, 'data/sponsors')) : []);

function verify(orderId, userId) {
  orders.get(orderId).status = 'paid';
  const payment = `pay_${orderId}`;
  const signature = crypto.createHmac('sha256', 'secret').update(`${orderId}|${payment}`).digest('hex');
  return post('verify-sponsor', { razorpay_order_id: orderId, razorpay_payment_id: payment, razorpay_signature: signature }, userId);
}

it('sells a sponsorship without an account and writes to the address in the form', async () => {
  const { status, orderId } = await create({ image: logo });
  const guestId = await load('entities/user.js').getGuestId();
  expect(status).toBe(200);
  expect(order(orderId)).toMatchObject({ user_id: guestId, status: 'created', product_type: 'sponsor' });
  expect(sponsor(orderId)).toMatchObject({ user_id: guestId, status: 2, website: 'https://example.com/', email: FORM.email });
  expect(logos()).toContain(sponsor(orderId).image);

  expect(await verify(orderId)).toMatchObject({ status: 200, success: true });
  expect(sponsor(orderId)).toMatchObject({ status: 0, token: `pay_${orderId}` });
  expect(order(orderId).status).toBe('paid');
  // The webhook of the same payment comes later.
  await event('payment.captured', orderId);
  await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledOnce());
  expect(sendEmail.mock.calls[0].slice(0, 2)).toEqual([FORM.email, FORM.name]);
});

it('never continues or blocks the order of another guest', async () => {
  const first = await create();
  const second = await create({ name: 'Another' });
  await verify(first.orderId);
  const third = await create({ name: 'Third' });
  expect(new Set([first.orderId, second.orderId, third.orderId]).size).toBe(3);
  expect([first, second, third].map(({ orderId }) => sponsor(orderId).name)).toEqual([FORM.name, 'Another', 'Third']);
  expect(sponsor(second.orderId).status).toBe(2);
});

it('activates a guest whose browser closed before the payment was confirmed', async () => {
  const { orderId } = await create();
  await event('payment.captured', orderId);
  expect(sponsor(orderId).status).toBe(0);
  await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledOnce());
  expect(sendEmail.mock.calls[0][0]).toBe(FORM.email);
});

it('writes about a failed payment only to the account, never to the address in the form', async () => {
  const guest = await create();
  await event('payment.failed', guest.orderId);
  expect(order(guest.orderId).status).toBe('failed');
  expect(sendEmail).not.toHaveBeenCalled();

  const { orderId } = await create({}, 101);
  await event('payment.failed', orderId);
  const { email, name } = db.prepare('SELECT email, name FROM user WHERE id = 101').get();
  expect(email).not.toBe(FORM.email);
  expect(sendEmail).toHaveBeenCalledOnce();
  expect(sendEmail.mock.calls[0].slice(0, 2)).toEqual([email, name]);
  expect(sendEmail.mock.calls[0][3]).toContain('/become-sponsor');
  expect(JSON.stringify(sendEmail.mock.calls[0])).not.toContain(FORM.name);
});

it.each([
  ['the page', async (id) => verify(id)],
  ['order.paid', async (id) => event('order.paid', id)],
  ['payment.captured', async (id) => event('payment.captured', id)],
])('activates once, with one email and a payment that can be refunded, when %s is first', async (_name, first) => {
  const { orderId } = await create();
  orders.get(orderId).status = 'paid';
  await first(orderId);
  await Promise.all([verify(orderId), event('order.paid', orderId), event('payment.captured', orderId)]);
  expect(sponsor(orderId)).toMatchObject({ status: 0, token: `pay_${orderId}` });
  expect(order(orderId)).toMatchObject({ status: 'paid', razorpay_payment_id: `pay_${orderId}` });
  await vi.waitFor(() => expect(sendEmail).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(sendEmail).toHaveBeenCalledOnce();

  await event('refund.processed', orderId);
  await event('payment.captured', orderId);
  expect(sponsor(orderId).status).toBe(1);
  expect(order(orderId).status).toBe('refunded');
  expect((await verify(orderId)).status).toBe(400);
});

it('activates an order whose payment is only known later', async () => {
  const { orderId } = await create();
  await event('order.paid', orderId);
  expect(sponsor(orderId)).toMatchObject({ status: 0, token: orderId });
  const { expires_at: expiresAt } = sponsor(orderId);
  expect(sendEmail).not.toHaveBeenCalled();
  await event('payment.captured', orderId);
  expect(sponsor(orderId)).toMatchObject({ status: 0, token: `pay_${orderId}`, expires_at: expiresAt });
  await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledOnce());
});

it('gives a paid renewal a new term, also in a row with the end of the last one', async () => {
  const { orderId } = await create({}, 101);
  db.prepare('UPDATE sponsor SET expires_at = ? WHERE order_id = ?').run('2020-01-01T00:00:00.000Z', orderId);
  await event('payment.captured', orderId);
  const days = (new Date(sponsor(orderId).expires_at) - Date.now()) / 86400000;
  expect(Math.round(days)).toBe(30);
});

it('reports a payment without a sponsorship, but not a repeated one', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { orderId } = await create({}, 101);
  const { id } = db.prepare('SELECT id FROM razorpay_order WHERE razorpay_order_id = ?').get(orderId);
  await event('payment.captured', orderId);
  await event('payment.captured', orderId);
  expect(error).not.toHaveBeenCalled();
  db.prepare('DELETE FROM sponsor WHERE order_id = ?').run(orderId);
  await event('payment.captured', orderId);
  // The order is deleted along with an abandoned sponsorship.
  db.prepare('DELETE FROM razorpay_order WHERE id = ?').run(id);
  await event('payment.captured', orderId);
  expect(error.mock.calls).toEqual([
    [expect.stringMatching(new RegExp(`no sponsorship for it {2}order=${id} user=101$`))],
    [expect.stringMatching(/no sponsorship for it {2}user=101$/)],
  ]);
  error.mockRestore();
});

it('keeps every attempt of an account, because an earlier one can still be paid', async () => {
  const first = await create({ image: logo, name: 'First' }, 101);
  const second = await create({ name: 'Second' }, 101);
  expect(sponsor(second.orderId)).toMatchObject({ user_id: 101, name: 'Second', image: '' });
  await event('payment.captured', first.orderId);
  expect(sponsor(first.orderId)).toMatchObject({ status: 0, name: 'First' });
  expect(logos()).toContain(sponsor(first.orderId).image);
});

it('sells an account another one only after the active one has ended', async () => {
  const { orderId } = await create({}, 101);
  await event('payment.authorized', orderId);
  expect((await create({}, 101)).status).toBe(409);
  await verify(orderId, 101);
  expect(await create({}, 101)).toMatchObject({ status: 400, error: expect.stringMatching(/^You already sponsor Acode until \d+ \w+ \d{4}\./) });
  db.prepare('UPDATE sponsor SET expires_at = ? WHERE order_id = ?').run('2020-01-01T00:00:00.000Z', orderId);
  const renewed = await create({}, 101);
  expect(await verify(renewed.orderId, 101)).toMatchObject({ success: true });
  expect(order(orderId).status).toBe('paid');
});

it('lets nobody confirm the order of another account, but a guest may sign in before paying', async () => {
  const { orderId } = await create({}, 101);
  expect((await verify(orderId, 102)).status).toBe(403);
  expect(sponsor(orderId).status).toBe(2);
  const guest = await create();
  expect(await verify(guest.orderId, 102)).toMatchObject({ success: true });
});

it('refuses a forged signature', async () => {
  const { orderId } = await create();
  orders.get(orderId).status = 'paid';
  const forged = { razorpay_order_id: orderId, razorpay_payment_id: 'pay_x', razorpay_signature: 'a'.repeat(64) };
  expect((await post('verify-sponsor', forged)).status).toBe(400);
  expect(sponsor(orderId).status).toBe(2);
});

it.each([
  { tier: 'constructor' },
  { name: ' ' },
  { email: 'nobody' },
  { website: 'javascript:alert(1)' },
  { website: 'hello' },
  { image: 'data:image/png;base64,AAAA' },
  // Drawing one can take minutes.
  { image: `data:image/png;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>').toString('base64')}` },
])('refuses %j before an order is created', async (change) => {
  expect((await create(change)).status).toBe(400);
  expect(orders.size).toBe(0);
});

it('has a single guest account that nobody can use or write to', async () => {
  const User = load('entities/user.js');
  const [id, again] = await Promise.all([User.getGuestId(), User.getGuestId()]);
  expect(again).toBe(id);
  expect(db.prepare('SELECT email, role FROM user WHERE id = ?').get(id)).toEqual({ email: 'guest@acode.invalid', role: 'deleted' });
  expect((await User.getUsersByFilter()).map(({ email }) => email)).not.toContain('guest@acode.invalid');
});

it('cleans up only old and unpaid sponsorships', async () => {
  const kept = {};
  // It would set `updated_at` to now.
  db.exec('DROP TRIGGER razorpay_order_updated_at');
  const add = async (name, status, { userId, old = true, renewed = false } = {}) => {
    const { orderId } = await create({ name, image: logo }, userId);
    db.prepare('UPDATE razorpay_order SET status = ? WHERE razorpay_order_id = ?').run(status, orderId);
    if (old) db.prepare('UPDATE sponsor SET created_at = ? WHERE order_id = ?').run(OLD, orderId);
    if (old && !renewed) db.prepare('UPDATE razorpay_order SET updated_at = ? WHERE razorpay_order_id = ?').run(OLD, orderId);
    kept[name] = sponsor(orderId).image;
    return orderId;
  };
  const active = await add('active', 'paid');
  db.prepare('UPDATE sponsor SET status = 0 WHERE order_id = ?').run(active);
  for (const status of ['paid', 'pending', 'refunding']) await add(status, status);
  await add('recent', 'created', { old: false });
  await add('renewed', 'created', { userId: 102, renewed: true });
  await add('created by an account', 'created', { userId: 101 });
  for (const status of ['created', 'failed', 'cancelled']) await add(`${status} by a guest`, status);

  await load('lib/abandonedSponsorships.js')('2026-01-01 00:00:00');

  const names = ['active', 'paid', 'pending', 'recent', 'refunding', 'renewed'];
  expect(db.prepare('SELECT name FROM sponsor ORDER BY name').pluck().all()).toEqual(names);
  expect(db.prepare('SELECT COUNT(*) FROM razorpay_order').pluck().get()).toBe(names.length);
  for (const [name, image] of Object.entries(kept)) expect(logos().includes(image)).toBe(names.includes(name));
});
