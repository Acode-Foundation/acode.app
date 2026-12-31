import crypto from 'node:crypto';
import cookieParser from 'cookie-parser';
import express from 'express';
import loadWithDb from './fixtures/loadWithDb.cjs';

// The real routes and order check on a database in memory. Only Razorpay, exchange rates and emails are fake. A step
// fails because a trigger refuses its write. Afterwards the order check has to do the rest.
const ORDER = 'order_1';
const PAYMENT = 'pay_1';
const PRODUCTS = ['plugin', 'acode_pro', 'sponsor'];
const ROUTES = ['the page', 'payment.captured', 'order.paid'];
const PAID = PRODUCTS.flatMap((product) => ROUTES.map((route) => [product, route]));
const SAVE = {
  plugin: 'INSERT ON purchase_order',
  acode_pro: 'UPDATE OF acode_pro ON user',
  sponsor: 'UPDATE OF status ON sponsor',
};
const CANCEL = { ...SAVE, plugin: 'UPDATE OF state ON purchase_order' };
const CANCELLED = { plugin: 'NEW.state = 1', acode_pro: 'NEW.acode_pro = 0', sponsor: 'NEW.status = 1' };
const VERIFY = { plugin: 'verify', acode_pro: 'verify-pro', sponsor: 'verify-sponsor' };
// Sponsors get no email about a refund.
const REFUND_EMAILS = { plugin: 1, acode_pro: 1, sponsor: 0 };

let db;
let server;
let routes;
let updateRazorpayOrders;
let rzpOrder;
let payments;
let razorpay;
const sendEmail = vi.fn(async () => {});
/** Lets other requests go on, as a real request to Razorpay does. */
const answer = async (value) => {
  await new Promise((resolve) => setTimeout(resolve, 2));
  return structuredClone(value);
};

// Only on this address: on all of them it could get a port that another program already has on 127.0.0.1.
beforeAll(async () => {
  const app = express().use(cookieParser(), express.json(), (req, res, next) => routes(req, res, next));
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
});

afterAll(() => server.close());

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const [key, value] of Object.entries({
    ADMIN_NAME: 'Admin',
    ADMIN_EMAIL: 'admin@example.com',
    ADMIN_PASSWORD: 'test-only',
    PG_KEY_SECRET: 'secret',
    PG_WEBHOOK_SECRET: '',
  })) {
    vi.stubEnv(key, value);
  }
  sendEmail.mockClear();
  razorpay = {
    orders: { fetch: vi.fn(() => answer(rzpOrder)), fetchPayments: vi.fn(() => answer({ items: payments })) },
    payments: {
      fetch: vi.fn((id) => answer(payments.find((payment) => payment.id === id))),
      refund: vi.fn(async () => refundAtRazorpay()),
    },
  };
  const app = loadWithDb(':memory:', {
    'lib/razorpay.js': () => razorpay,
    'lib/sendEmail.js': sendEmail,
    'lib/exchangeRates.js': { convertPrice: vi.fn() },
  });
  db = app.db;
  for (const name of ['user', 'login', 'plugin', 'comment']) app.load(`entities/${name}.js`);
  routes = app.load('apis/razorpay.js');
  updateRazorpayOrders = app.load('lib/updateRazorpayOrders.js');
  db.exec(`INSERT INTO user (id, name, email, password) VALUES (7, 'Buyer', 'buyer@example.com', 'x');
    INSERT INTO login (user_id, token, expired_at) VALUES (7, 'token-7', '2999-01-01');
    INSERT INTO plugin (id, name, user_id, price) VALUES ('test.plugin', 'Test plugin', 7, 100);`);
});

afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** An order that was just paid, while we have only seen that it was created. */
function paidOrder(product) {
  const notes = { userId: 7, original_amount_inr: 100, ...(product === 'plugin' ? { pluginId: 'test.plugin' } : { type: product }) };
  rzpOrder = { id: ORDER, status: 'paid', amount: 10000, currency: 'INR', notes };
  payments = [
    { id: 'pay_0', status: 'failed' },
    { id: PAYMENT, status: 'captured' },
  ];
  db.prepare(
    `INSERT INTO razorpay_order (razorpay_order_id, user_id, plugin_id, product_type, amount, amount_inr, created_at)
     VALUES (?, 7, ?, ?, 10000, 100, datetime('now', '-1 day'))`,
  ).run(ORDER, product === 'plugin' ? 'test.plugin' : null, product);
  if (product === 'sponsor') {
    db.prepare(
      "INSERT INTO sponsor (name, token, email, order_id, user_id, package_name, tier) VALUES ('S', ?, 's@example.com', ?, 7, 'web', 'gold')",
    ).run(ORDER, ORDER);
  }
}

function refundAtRazorpay() {
  payments = payments.map((payment) => (payment.id === PAYMENT ? { ...payment, status: 'refunded' } : payment));
}

async function post(url, body = {}) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: 'token=token-7' },
    body: JSON.stringify(body),
  });
  return { ...(await res.json()), status: res.status };
}

/** Emails are sent without waiting for them. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function event(name) {
  const payment = { entity: { id: PAYMENT, order_id: ORDER } };
  return post('webhook', { event: name, payload: { payment, order: { entity: { id: ORDER } }, refund: { entity: { payment_id: PAYMENT } } } });
}

function call(route, product) {
  if (route !== 'the page') return event(route);
  const signature = crypto.createHmac('sha256', 'secret').update(`${ORDER}|${PAYMENT}`).digest('hex');
  return post(VERIFY[product], { razorpay_order_id: ORDER, razorpay_payment_id: PAYMENT, razorpay_signature: signature, pluginId: 'test.plugin' });
}

async function send(route, product) {
  const res = await call(route, product);
  await settle();
  return res;
}

async function check() {
  await updateRazorpayOrders();
  await settle();
}

/** Runs a request while the database refuses a write. */
async function without(trigger, when, request) {
  db.exec(`CREATE TRIGGER broken BEFORE ${trigger} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'broken'); END`);
  const res = await request();
  db.exec('DROP TRIGGER broken');
  return res;
}
const withoutStatus = (status, request) => without('UPDATE OF status ON razorpay_order', `NEW.status = '${status}'`, request);

const order = () => db.prepare('SELECT status, razorpay_payment_id AS payment FROM razorpay_order').get();

function owns(product) {
  if (product === 'plugin') return db.prepare('SELECT 1 FROM purchase_order WHERE state = 0 AND token = ?').all(PAYMENT).length === 1;
  if (product === 'sponsor') return db.prepare('SELECT 1 FROM sponsor WHERE status = 0 AND token = ?').all(PAYMENT).length === 1;
  return db.prepare('SELECT 1 FROM user WHERE acode_pro = 1 AND pro_purchase_token = ?').all(PAYMENT).length === 1;
}

const purchases = () =>
  ['SELECT acode_pro, pro_purchase_token, pro_purchased_at FROM user WHERE id = 7', 'SELECT * FROM purchase_order', 'SELECT * FROM sponsor'].map(
    (sql) => db.prepare(sql).all(),
  );

describe.each(PAID)('a paid %s order reported by %s', (product, route) => {
  beforeEach(() => paidOrder(product));

  it('is saved once', async () => {
    expect((await send(route, product)).status).toBe(200);
    expect(order()).toEqual({ status: 'paid', payment: PAYMENT });
    expect(owns(product)).toBe(true);
    const before = purchases();
    for (const again of [...ROUTES, ...ROUTES]) await send(again, product);
    await check();
    expect(order()).toEqual({ status: 'paid', payment: PAYMENT });
    expect(purchases()).toEqual(before);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('is repeated by the order check if the purchase could not be saved', async () => {
    const res = await without(SAVE[product], '1', () => send(route, product));
    expect(res.success).not.toBe(true);
    expect(order()).toEqual({ status: 'pending', payment: PAYMENT });
    expect(owns(product)).toBe(false);
    expect(sendEmail).not.toHaveBeenCalled();

    await check();
    expect(order().status).toBe('paid');
    expect(owns(product)).toBe(true);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('is repeated by the order check if its payment could not be stored', async () => {
    await withoutStatus('pending', () => send(route, product));
    expect(order()).toEqual({ status: 'created', payment: null });
    expect(owns(product)).toBe(false);
    await check();
    expect(order().status).toBe('paid');
    expect(owns(product)).toBe(true);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('is not activated or emailed again if only the order could not be marked as paid', async () => {
    await withoutStatus('paid', () => send(route, product));
    expect(order()).toEqual({ status: 'pending', payment: PAYMENT });
    expect(owns(product)).toBe(true);
    const before = purchases();
    await check();
    expect(order().status).toBe('paid');
    expect(purchases()).toEqual(before);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('is found by the order check again if an earlier attempt had failed', async () => {
    db.exec("UPDATE razorpay_order SET status = 'failed'");
    await without(SAVE[product], '1', () => send(route, product));
    await check();
    expect(order().status).toBe('paid');
    expect(owns(product)).toBe(true);
  });

  it('is not saved after a refund', async () => {
    await without(SAVE[product], '1', () => send(route, product));
    refundAtRazorpay();
    await event('refund.processed');
    const res = await send(route, product);
    if (route === 'the page') expect(res.status).toBe(400);
    await check();
    expect(order().status).toBe('refunded');
    expect(owns(product)).toBe(false);
  });

  it('is cancelled if a refund is recorded before the purchase is saved', async () => {
    db.exec(`CREATE TRIGGER refund BEFORE ${SAVE[product]} BEGIN UPDATE razorpay_order SET status = 'refunded'; END`);
    await send(route, product);
    expect(order().status).toBe('refunded');
    expect(owns(product)).toBe(false);
  });

  it('is cancelled if refund.processed is between cancelling and marking the order as refunded', async () => {
    db.exec(`CREATE TRIGGER refund BEFORE ${SAVE[product]} BEGIN UPDATE razorpay_order SET status = 'refunding'; END`);
    await send(route, product);
    expect(order().status).toBe('refunding');
    expect(owns(product)).toBe(false);
  });

  it('is cancelled by the order check if that failed after such a refund', async () => {
    db.exec(`CREATE TRIGGER refund BEFORE ${SAVE[product]} BEGIN UPDATE razorpay_order SET status = 'refunded'; END`);
    await without(CANCEL[product], CANCELLED[product], () => send(route, product));
    db.exec('DROP TRIGGER refund');
    refundAtRazorpay();
    expect(order().status).toBe('refunded');
    expect(owns(product)).toBe(true);
    sendEmail.mockClear();
    await check();
    expect(order().status).toBe('refunded');
    expect(owns(product)).toBe(false);
    // The webhook that recorded the refund sent the email.
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe.each(PRODUCTS)('a %s order', (product) => {
  beforeEach(() => paidOrder(product));

  it('is saved once if the page, both webhooks and the order check come at the same time', async () => {
    await Promise.all([...ROUTES, ...ROUTES].map((route) => call(route, product)).concat(updateRazorpayOrders()));
    await settle();
    expect(order()).toEqual({ status: 'paid', payment: PAYMENT });
    expect(owns(product)).toBe(true);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('stays open if order.paid comes before its payment is known', async () => {
    const captured = payments;
    payments = [];
    await send('order.paid', product);
    expect(order()).toEqual({ status: 'pending', payment: null });
    // Only a sponsorship can get its payment later.
    expect(db.prepare('SELECT acode_pro FROM user WHERE id = 7').get().acode_pro).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
    payments = captured;
    await check();
    expect(order()).toEqual({ status: 'paid', payment: PAYMENT });
    expect(owns(product)).toBe(true);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('is left alone if order.paid comes again', async () => {
    await send('order.paid', product);
    razorpay.orders.fetchPayments.mockClear();
    await send('order.paid', product);
    expect(razorpay.orders.fetchPayments).not.toHaveBeenCalled();
    expect(order()).toEqual({ status: 'paid', payment: PAYMENT });
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('stays open if Razorpay does not answer order.paid', async () => {
    razorpay.orders.fetchPayments.mockRejectedValueOnce(new Error('Unavailable'));
    await send('order.paid', product);
    expect(order().status).toBe('pending');
    await check();
    expect(order().status).toBe('paid');
    expect(owns(product)).toBe(true);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  describe('that was refunded', () => {
    beforeEach(async () => {
      await send('payment.captured', product);
      sendEmail.mockClear();
      refundAtRazorpay();
    });

    it('is cancelled once, also if refund.processed is delivered again or twice at the same time', async () => {
      await Promise.all([event('refund.processed'), event('refund.processed')]);
      await event('refund.created');
      await event('refund.processed');
      await check();
      expect(order().status).toBe('refunded');
      expect(owns(product)).toBe(false);
      expect(sendEmail).toHaveBeenCalledTimes(REFUND_EMAILS[product]);
    });

    it.each([
      ['refunding', 'paid', true],
      ['refunded', 'refunding', false],
    ])('is repeated by the order check if it could not be marked as %s', async (failing, left, owned) => {
      await withoutStatus(failing, () => send('refund.processed'));
      expect(order().status).toBe(left);
      expect(owns(product)).toBe(owned);
      expect(sendEmail).not.toHaveBeenCalled();
      await check();
      expect(order().status).toBe('refunded');
      expect(owns(product)).toBe(false);
      expect(sendEmail).toHaveBeenCalledTimes(REFUND_EMAILS[product]);
    });

    it('is repeated by the order check if the purchase could not be cancelled', async () => {
      await without(CANCEL[product], '1', () => send('refund.processed'));
      expect(order().status).toBe('refunding');
      expect(owns(product)).toBe(true);
      expect(sendEmail).not.toHaveBeenCalled();
      await check();
      expect(order().status).toBe('refunded');
      expect(owns(product)).toBe(false);
      expect(sendEmail).toHaveBeenCalledTimes(REFUND_EMAILS[product]);
    });

    it('is not activated by an old payment', async () => {
      await event('refund.processed');
      for (const route of ROUTES) await send(route, product);
      expect(order().status).toBe('refunded');
      expect(owns(product)).toBe(false);
    });
  });
});

describe.each([
  ['refund-plugin', 'plugin'],
  ['refund-pro', 'acode_pro'],
])('%s', (url, product) => {
  beforeEach(async () => {
    paidOrder(product);
    await send('the page', product);
    sendEmail.mockClear();
  });
  const refund = async () => {
    const res = await post(url, { orderId: db.prepare('SELECT id FROM purchase_order').pluck().get() });
    await settle();
    return res;
  };

  it.each([
    ['the webhook', () => event('refund.processed')],
    ['the order check', () => updateRazorpayOrders()],
  ])('leaves the one email to %s', async (_name, finish) => {
    expect(await refund()).toMatchObject({ status: 200, success: true });
    expect(owns(product)).toBe(false);
    expect(order().status).toBe('refunding');
    expect(sendEmail).not.toHaveBeenCalled();
    await finish();
    await event('refund.processed');
    await check();
    expect(order().status).toBe('refunded');
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('does not reopen a refund that the webhook finished first', async () => {
    razorpay.payments.refund.mockImplementationOnce(async () => {
      refundAtRazorpay();
      await event('refund.processed');
    });
    // The webhook cancels the purchase before the route does.
    await refund();
    await check();
    expect(order().status).toBe('refunded');
    expect(sendEmail).toHaveBeenCalledOnce();
  });
});

describe('Pro from the website next to Pro from a store', () => {
  const link = (status) =>
    db.exec(`INSERT INTO pro_link_request (user_id, store, order_id, purchase_id, purchased_at, status)
      VALUES (7, 'google_play', 'GPA.1', 'GPA.1', '2026-01-02', '${status}')`);
  const user = () => db.prepare('SELECT acode_pro, pro_purchase_token, pro_purchased_at FROM user WHERE id = 7').get();

  it.each([
    ['the webhook', () => event('refund.processed')],
    ['the order check', () => updateRazorpayOrders()],
    ['the page', () => post('refund-pro')],
  ])('stays without the website payment after a refund by %s', async (_name, refund) => {
    paidOrder('acode_pro');
    // The app linked it before the payment arrived.
    link('approved');
    db.exec('UPDATE user SET acode_pro = 1');
    await send('payment.captured', 'acode_pro');
    expect(user()).toMatchObject({ acode_pro: 1, pro_purchase_token: PAYMENT });
    refundAtRazorpay();
    await refund();
    await settle();
    expect(user()).toEqual({ acode_pro: 1, pro_purchase_token: null, pro_purchased_at: null });
  });

  it('is lost if the request for the store purchase still waits', async () => {
    paidOrder('acode_pro');
    link('pending');
    await send('payment.captured', 'acode_pro');
    refundAtRazorpay();
    await event('refund.processed');
    expect(user().acode_pro).toBe(0);
  });
});
