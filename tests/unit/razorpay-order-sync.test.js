import loadWithDb from './fixtures/loadWithDb.cjs';

// The real check, entities and activation on a database in memory. Only Razorpay and emails are fake. A step fails
// because a trigger refuses its write.
const ORDER = 'order_1';
const PAYMENT = 'pay_1';
const PURCHASED = 0;
const CANCELED = 1;
const PRODUCTS = ['plugin', 'acode_pro', 'sponsor'];
// Errors of Razorpay that say nothing about whether the order is paid.
const API_ERRORS = [
  ['a wrong API key', { statusCode: 400, error: { code: 'BAD_REQUEST_ERROR', description: 'The api key provided is invalid' } }],
  ['a refused API key', { statusCode: 401, error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } }],
  ['keys of the other mode', { statusCode: 400, error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' } }],
  ['too many requests', { statusCode: 429, error: { code: 'BAD_REQUEST_ERROR', description: 'Too many requests' } }],
  ['a server error', { statusCode: 500, error: { code: 'SERVER_ERROR', description: 'We are facing some trouble' } }],
];
const SAVE = {
  plugin: 'INSERT ON purchase_order',
  acode_pro: 'UPDATE OF acode_pro ON user',
  sponsor: 'UPDATE OF status ON sponsor',
};
const CANCEL = { ...SAVE, plugin: 'UPDATE OF state ON purchase_order' };

let db;
let updateRazorpayOrders;
let ensurePurchaseOwnership;
let notifyRefund;
let rzpOrder;
let payments;
let razorpay;
const sendEmail = vi.fn(async () => {});

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const [key, value] of Object.entries({ ADMIN_NAME: 'Admin', ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'test-only' })) {
    vi.stubEnv(key, value);
  }
  sendEmail.mockClear();
  razorpay = {
    orders: {
      fetch: vi.fn(async () => rzpOrder),
      fetchPayments: vi.fn(async () => ({ items: payments })),
    },
    payments: { fetch: vi.fn(async (id) => payments.find((payment) => payment.id === id)) },
  };
  const server = loadWithDb(':memory:', { 'lib/razorpay.js': () => razorpay, 'lib/sendEmail.js': sendEmail });
  db = server.db;
  for (const name of ['user', 'plugin', 'comment', 'sponsor', 'purchaseOrder', 'razorpayOrder']) server.load(`entities/${name}.js`);
  updateRazorpayOrders = server.load('lib/updateRazorpayOrders.js');
  ensurePurchaseOwnership = server.load('lib/ensurePurchaseOwnership.js');
  notifyRefund = server.load('lib/notifyRefund.js');
  db.exec(`INSERT INTO user (id, name, email, password) VALUES (7, 'Buyer', 'buyer@example.com', 'x');
    INSERT INTO plugin (id, name, user_id, price) VALUES ('test.plugin', 'Test plugin', 7, 100);`);
});

afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** An order that Razorpay calls paid, while we have only seen that it was created. */
function paidOrder(product, status = 'created') {
  const notes = { userId: 7, original_amount_inr: 100, ...(product === 'plugin' ? { pluginId: 'test.plugin' } : { type: product }) };
  rzpOrder = { id: ORDER, status: 'paid', amount: 10000, currency: 'INR', notes };
  payments = [
    { id: 'pay_0', status: 'failed' },
    { id: PAYMENT, status: 'captured' },
  ];
  db.prepare(
    `INSERT INTO razorpay_order (razorpay_order_id, user_id, plugin_id, product_type, amount, amount_inr, status, created_at)
     VALUES (?, 7, ?, ?, 10000, 100, ?, datetime('now', '-1 day'))`,
  ).run(ORDER, product === 'plugin' ? 'test.plugin' : null, product, status);
  if (product === 'sponsor') {
    db.prepare(
      "INSERT INTO sponsor (name, token, email, order_id, user_id, package_name, tier) VALUES ('S', ?, 's@example.com', ?, 7, 'web', 'gold')",
    ).run(ORDER, ORDER);
  }
}

function refund() {
  payments = payments.map((payment) => (payment.id === PAYMENT ? { ...payment, status: 'refunded' } : payment));
}

const order = () => db.prepare('SELECT status, razorpay_payment_id AS payment FROM razorpay_order').get();

function owns(product) {
  if (product === 'plugin') return db.prepare('SELECT 1 FROM purchase_order WHERE state = ? AND token = ?').all(PURCHASED, PAYMENT).length === 1;
  if (product === 'sponsor') return db.prepare('SELECT 1 FROM sponsor WHERE status = ? AND token = ?').all(PURCHASED, PAYMENT).length === 1;
  return db.prepare('SELECT 1 FROM user WHERE acode_pro = 1 AND pro_purchase_token = ?').all(PAYMENT).length === 1;
}

/** Runs the check while the database refuses a write. */
async function runWithout(event, when = '1') {
  db.exec(`CREATE TRIGGER broken BEFORE ${event} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'broken'); END`);
  await run();
  db.exec('DROP TRIGGER broken');
}

/** Emails are sent without waiting for them. */
async function run() {
  await updateRazorpayOrders();
  await new Promise((resolve) => setTimeout(resolve));
}

const withoutStatus = (status) => runWithout('UPDATE OF status ON razorpay_order', `NEW.status = '${status}'`);

describe.each(PRODUCTS)('a paid %s order', (product) => {
  beforeEach(() => paidOrder(product));

  it('saves the purchase once', async () => {
    await run();
    expect(order()).toEqual({ status: 'paid', payment: PAYMENT });
    expect(owns(product)).toBe(true);
    await run();
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('is tried again if the purchase could not be saved', async () => {
    await runWithout(SAVE[product]);
    // Open, so that nobody can pay again and the next run finds it.
    expect(order()).toEqual({ status: 'pending', payment: PAYMENT });
    expect(owns(product)).toBe(false);
    expect(sendEmail).not.toHaveBeenCalled();

    await run();
    expect(order().status).toBe('paid');
    expect(owns(product)).toBe(true);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('is tried again if its payment could not be stored', async () => {
    await withoutStatus('pending');
    expect(order()).toEqual({ status: 'created', payment: null });
    expect(owns(product)).toBe(false);
    await run();
    expect(order().status).toBe('paid');
    expect(owns(product)).toBe(true);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('is not activated or emailed again if only the order could not be marked as paid', async () => {
    await withoutStatus('paid');
    expect(order().status).toBe('pending');
    expect(owns(product)).toBe(true);
    const saved = () => ['user', 'purchase_order', 'sponsor'].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
    const before = saved();
    await run();
    expect(order().status).toBe('paid');
    expect(saved()).toEqual(before);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('is not activated by a retry after a refund', async () => {
    await runWithout(SAVE[product]);
    refund();
    await run();
    expect(order()).toEqual({ status: 'refunded', payment: PAYMENT });
    expect(owns(product)).toBe(false);
    expect(db.prepare('SELECT acode_pro FROM user WHERE id = 7').get().acode_pro).toBe(0);
  });

  it('does not save the purchase if a webhook starts a refund after the order was selected', async () => {
    razorpay.orders.fetchPayments.mockImplementationOnce(async () => {
      db.exec("UPDATE razorpay_order SET status = 'refunding'");
      return { items: payments };
    });
    await run();
    expect(order().status).toBe('refunding');
    expect(owns(product)).toBe(false);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('cancels the purchase if a webhook records the refund while it is saved', async () => {
    // The webhook found no purchase to cancel yet.
    db.exec(`CREATE TRIGGER refund AFTER ${SAVE[product]} WHEN NOT EXISTS (SELECT 1 FROM razorpay_order WHERE status = 'refunded')
      BEGIN UPDATE razorpay_order SET status = 'refunded'; END`);
    await run();
    expect(order().status).toBe('refunded');
    expect(owns(product)).toBe(false);
  });

  it('is tried again if the purchase of an order that a webhook refunded meanwhile could not be cancelled', async () => {
    db.exec(`CREATE TRIGGER refund AFTER ${SAVE[product]} WHEN NOT EXISTS (SELECT 1 FROM razorpay_order WHERE status = 'refunded')
      BEGIN UPDATE razorpay_order SET status = 'refunded'; END`);
    razorpay.payments.fetch.mockResolvedValue({ id: PAYMENT, status: 'refunded' });
    const [table, column, value] = { plugin: ['purchase_order', 'state', 1], acode_pro: ['user', 'acode_pro', 0], sponsor: ['sponsor', 'status', 1] }[
      product
    ];
    await runWithout(`UPDATE OF ${column} ON ${table}`, `NEW.${column} = ${value}`);
    expect(order().status).toBe('refunded');
    expect(owns(product)).toBe(true);
    sendEmail.mockClear();

    await run();
    expect(order().status).toBe('refunded');
    expect(owns(product)).toBe(false);
    // The webhook has sent the email about the refund.
    expect(sendEmail).not.toHaveBeenCalled();
    razorpay.payments.fetch.mockClear();
    await run();
    expect(razorpay.payments.fetch).not.toHaveBeenCalled();
  });

  it('sends one email if a webhook saves the purchase at the same time', async () => {
    // The first request finds the order paid, and the second one belongs to saving the purchase.
    razorpay.orders.fetch.mockResolvedValueOnce(rzpOrder).mockImplementationOnce(async () => {
      await ensurePurchaseOwnership(ORDER, PAYMENT);
      return rzpOrder;
    });
    await run();
    expect(order().status).toBe('paid');
    expect(owns(product)).toBe(true);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('leaves a new checkout alone that uses the row of the order', async () => {
    razorpay.orders.fetchPayments.mockImplementationOnce(async () => {
      db.exec("UPDATE razorpay_order SET razorpay_order_id = 'order_2'");
      return { items: payments };
    });
    await run();
    expect(order()).toEqual({ status: 'created', payment: null });
    expect(owns(product)).toBe(true);
  });

  it.each(API_ERRORS)('is not cancelled by %s', async (_name, error) => {
    razorpay.orders.fetch.mockRejectedValueOnce(error);
    await run();
    expect(order().status).toBe('created');
    razorpay.orders.fetchPayments.mockRejectedValueOnce(error);
    await run();
    expect(order().status).toBe('created');
    await run();
    expect(order().status).toBe('paid');
    expect(owns(product)).toBe(true);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  describe('that was refunded', () => {
    beforeEach(async () => {
      await run();
      sendEmail.mockClear();
      refund();
    });
    // Sponsors get no email about a refund.
    const emails = product === 'sponsor' ? 0 : 1;

    it('cancels the purchase once', async () => {
      await run();
      await run();
      expect(order().status).toBe('refunded');
      expect(owns(product)).toBe(false);
      expect(sendEmail).toHaveBeenCalledTimes(emails);
    });

    it('is not emailed again if a webhook recorded the refund after the order was selected', async () => {
      razorpay.payments.fetch.mockImplementationOnce(async () => {
        db.exec("UPDATE razorpay_order SET status = 'refunded'");
        await notifyRefund(PAYMENT);
        return payments.find((payment) => payment.id === PAYMENT);
      });
      await run();
      expect(order().status).toBe('refunded');
      expect(owns(product)).toBe(false);
      expect(sendEmail).toHaveBeenCalledTimes(emails);
    });

    it.each([
      ['refunding', 'paid', true],
      ['refunded', 'refunding', false],
    ])('is tried again if it could not be marked as %s', async (failing, left, owned) => {
      await withoutStatus(failing);
      expect(order().status).toBe(left);
      expect(owns(product)).toBe(owned);
      expect(sendEmail).not.toHaveBeenCalled();
      await run();
      expect(order().status).toBe('refunded');
      expect(owns(product)).toBe(false);
      expect(sendEmail).toHaveBeenCalledTimes(emails);
    });

    it('is tried again if the purchase could not be cancelled', async () => {
      await runWithout(CANCEL[product]);
      expect(order().status).toBe('refunding');
      expect(owns(product)).toBe(true);
      expect(sendEmail).not.toHaveBeenCalled();
      await run();
      expect(order().status).toBe('refunded');
      expect(owns(product)).toBe(false);
      expect(sendEmail).toHaveBeenCalledTimes(emails);
    });

    it.each(API_ERRORS)('stays paid after %s', async (_name, error) => {
      razorpay.payments.fetch.mockRejectedValueOnce(error);
      await run();
      expect(order().status).toBe('paid');
      expect(owns(product)).toBe(true);
      await run();
      expect(order().status).toBe('refunded');
    });
  });
});

it('sets the amount of a refunded plugin to 0', async () => {
  paidOrder('plugin');
  await run();
  refund();
  await run();
  expect(db.prepare('SELECT state, amount FROM purchase_order').get()).toEqual({ state: CANCELED, amount: 0 });
});

it('keeps an order open that is paid without a known payment', async () => {
  paidOrder('acode_pro');
  payments = [{ id: 'pay_0', status: 'failed' }];
  await run();
  expect(order()).toEqual({ status: 'created', payment: null });
  expect(db.prepare('SELECT acode_pro FROM user WHERE id = 7').get().acode_pro).toBe(0);
});

it('still records payments that are in progress or failed', async () => {
  paidOrder('plugin');
  rzpOrder.status = 'attempted';
  payments = [{ id: PAYMENT, status: 'authorized' }];
  await run();
  expect(order()).toEqual({ status: 'pending', payment: PAYMENT });
  payments = [{ id: PAYMENT, status: 'failed' }];
  await run();
  expect(order().status).toBe('failed');
});
