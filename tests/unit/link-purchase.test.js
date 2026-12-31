import express from 'express';
import createAppStoreSigner from './fixtures/appStoreSigner.cjs';
import loadWithDb from './fixtures/loadWithDb.cjs';

const fs = require('node:fs');
const { AppStoreServerAPIClient } = require('@apple/app-store-server-library');
const { google } = require('googleapis');

const FREE_APP = 'com.foxdebug.acodefree';
const PAID = Date.UTC(2026, 0, 2);
const PRO = { store: 'google_play', package: FREE_APP, productId: 'acode_pro_new', token: 'pro-token' };
const PLUGIN = { store: 'google_play', package: FREE_APP, productId: 'plugin_1', token: 'plugin-token' };
const apple = await createAppStoreSigner();

let db;
let load;
let server;
let origin;
let sendEmail;
/** What Google Play knows: purchases by token, and orders by id. */
let purchases;
let orders;
let getPurchase;
let payment;

beforeEach(async () => {
  for (const name of ['PRIVATE_KEY', 'KEY_ID', 'ISSUER_ID']) vi.stubEnv(`APPLE_STORE_${name}`, 'test');
  Object.assign(process.env, { ADMIN_EMAIL: 'admin@example.com', ADMIN_NAME: 'Admin', ADMIN_PASSWORD: 'x' });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { readFileSync } = fs;
  vi.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) =>
    String(file).endsWith('AppleRootCA-G3.cer') ? apple.root : readFileSync(file, ...args),
  );

  purchases = {
    'pro-token': { productId: 'acode_pro_new', purchaseState: 0, orderId: 'GPA.1' },
    'pro-token-2': { productId: 'acode_pro_new', purchaseState: 0, orderId: 'GPA.2' },
    'plugin-token': { productId: 'plugin_1', purchaseState: 0, orderId: 'GPA.3' },
  };
  orders = {
    'GPA.1': { orderId: 'GPA.1', state: 'PROCESSED', createTime: new Date(PAID).toISOString(), lineItems: [{ productId: 'acode_pro_new' }] },
    'GPA.2': { orderId: 'GPA.2', state: 'PROCESSED', createTime: new Date(PAID).toISOString(), lineItems: [{ productId: 'acode_pro_new' }] },
  };
  const find = (item) => {
    if (!item) throw Object.assign(new Error('secret plugin-token pro-token'), { status: 404 });
    return { data: item };
  };
  getPurchase = vi.fn(async ({ token, productId }) => find(purchases[token]?.productId === productId ? purchases[token] : null));
  vi.spyOn(google, 'androidpublisher').mockReturnValue({
    orders: { get: async ({ orderId }) => find(orders[orderId]) },
    purchases: { products: { get: (...args) => getPurchase(...args) } },
  });

  sendEmail = vi.fn(async () => {});
  const pass = (_req, _res, next) => next();
  ({ db, load } = loadWithDb(':memory:', {
    'lib/sendEmail.js': sendEmail,
    'lib/razorpay.js': () => ({ orders: { fetch: async () => payment }, payments: { fetch: async () => ({ status: 'refunded' }) } }),
    'lib/notifyPurchase.js': async () => {},
    'lib/notifyRefund.js': async () => {},
    'lib/rateLimits.js': new Proxy({}, { get: () => pass }),
  }));
  load('entities/user.js');
  load('entities/login.js');
  load('entities/plugin.js');
  load('entities/comment.js');
  await vi.waitFor(() => expect(db.prepare("SELECT COUNT(*) FROM user WHERE role = 'admin'").pluck().get()).toBe(1));
  db.exec(`INSERT INTO user (id, name, email, password) VALUES (50, 'Ann', 'ann@example.com', ''), (51, 'Bob', 'bob@example.com', '');
    INSERT INTO login (user_id, token, type, expired_at) SELECT id, 'admin', 'app', '2999-01-01' FROM user WHERE role = 'admin';
    INSERT INTO login (user_id, token, type, expired_at) VALUES (50, 'ann', 'app', '2999-01-01'), (51, 'bob', 'app', '2999-01-01')`);
  addPlugin('one.plugin', 'plugin_1');

  const app = express();
  app.use(require('cookie-parser')(), express.json());
  app.use('/api/purchases', load('apis/purchases.js'));
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  // Loading the modules prints something too.
  console.error.mockClear();
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  // Tokens and order ids must never get into the log.
  expect(JSON.stringify([console.error, console.warn].flatMap(({ mock }) => mock.calls))).not.toMatch(/-token|GPA\./);
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(() => apple.close());

/** Fills every column that must have a value. */
function addPlugin(id, sku) {
  const values = { id, sku, name: id, price: 100, user_id: 51, status: 1 };
  for (const { name, notnull, dflt_value: preset, type } of db.pragma('table_info(plugin)')) {
    if (notnull && preset == null && !(name in values)) values[name] = /INT|REAL|NUM/i.test(type) ? 0 : '';
  }
  const columns = Object.keys(values);
  db.prepare(`INSERT INTO plugin (${columns}) VALUES (${columns.map(() => '?')})`).run(Object.values(values));
}

async function send(token, body) {
  const res = await fetch(`${origin}/api/purchases/link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-auth-token': token },
    body: JSON.stringify(body),
  });
  return { status: res.status, ...(await res.json()) };
}
/** Links them, and returns only what happened to each. */
const link = async (token, ...list) => (await send(token, { purchases: list })).results.map(({ status }) => status);
const hasPro = (id) => Boolean(db.prepare('SELECT acode_pro FROM user WHERE id = ?').pluck().get(id));
const buyer = () => db.prepare("SELECT user_id, state FROM purchase_order WHERE order_id = 'GPA.3'").get();
const refund = (refunded) => load('lib/refundPurchase.js').refundGooglePurchase(google.androidpublisher(), { packageName: FREE_APP, ...refunded });

it('needs a sign-in and a list of purchases', async () => {
  expect((await send('nobody', { purchases: [PRO] })).status).toBe(401);
  for (const purchases of [undefined, {}, [], Array(21).fill(PRO)]) expect((await send('ann', { purchases })).status).toBe(400);
  expect(getPurchase).not.toHaveBeenCalled();
});

it('links Pro and a plugin together, and again without a change', async () => {
  for (let i = 0; i < 2; i += 1) {
    expect(await send('ann', { purchases: [PRO, PLUGIN] })).toEqual({
      status: 200,
      pro: true,
      results: [
        { productId: 'acode_pro_new', status: 'linked' },
        { productId: 'plugin_1', status: 'linked' },
      ],
    });
  }
  expect(buyer()).toEqual({ user_id: 50, state: 0 });
  expect(db.prepare('SELECT user_id, order_id, status, decided_by FROM pro_link_request').all()).toEqual([
    { user_id: 50, order_id: 'GPA.1', status: 'approved', decided_by: null },
  ]);
  // Otherwise the website would offer a refund through Razorpay.
  expect(db.prepare('SELECT pro_purchase_token, pro_purchased_at FROM user WHERE id = 50').get()).toEqual({
    pro_purchase_token: null,
    pro_purchased_at: null,
  });
  expect(sendEmail).not.toHaveBeenCalled();
});

describe('Pro bought before v1.7.0', () => {
  const ORIGINAL = { ...PRO, productId: 'acode_pro', token: 'original-token' };

  beforeEach(() => {
    purchases['original-token'] = { productId: 'acode_pro', purchaseState: 0, orderId: 'GPA.4', purchaseTimeMillis: String(PAID) };
    orders['GPA.4'] = { ...orders['GPA.1'], orderId: 'GPA.4', lineItems: [{ productId: 'acode_pro' }] };
  });

  it.each(['with', 'without'])('is linked %s its order', async (kind) => {
    if (kind === 'without') orders['GPA.4'] = undefined;
    expect(await link('ann', ORIGINAL)).toEqual(['linked']);
    expect(hasPro(50)).toBe(true);
    expect(db.prepare('SELECT order_id, purchased_at FROM pro_link_request').get()).toEqual({
      order_id: 'GPA.4',
      purchased_at: new Date(PAID).toISOString(),
    });
    expect(await link('bob', ORIGINAL)).toEqual(['taken']);
  });

  it('is refused if it was refunded, made up or from the App Store', async () => {
    expect(await link('ann', { ...ORIGINAL, token: 'plugin-token' }, { ...ORIGINAL, store: 'app_store' })).toEqual(['refused', 'refused']);
    orders['GPA.4'].state = 'REFUNDED';
    expect(await link('ann', ORIGINAL)).toEqual(['refused']);
    orders['GPA.4'] = undefined;
    purchases['original-token'].purchaseState = 1;
    expect(await link('ann', ORIGINAL)).toEqual(['refused']);
    expect(hasPro(50)).toBe(false);
  });
});

it('asks again if the order of a new purchase is missing', async () => {
  orders['GPA.1'] = undefined;
  expect(await link('ann', PRO)).toEqual(['unavailable']);
});

it('leaves a purchase with the first account', async () => {
  await link('ann', PRO, PLUGIN);
  expect(await link('bob', PRO, PLUGIN)).toEqual(['taken', 'taken']);
  expect(hasPro(51)).toBe(false);
  expect(buyer().user_id).toBe(50);
});

it('gives a purchase to one account when two ask at the same time', async () => {
  const answers = await Promise.all([link('ann', PRO, PLUGIN), link('bob', PRO, PLUGIN)]);
  for (const index of [0, 1]) expect(answers.map((statuses) => statuses[index]).sort()).toEqual(['linked', 'taken']);
  expect(hasPro(50)).not.toBe(hasPro(51));
});

it('links a plugin that was installed before the person signed in, without a second order', async () => {
  db.exec(`INSERT INTO purchase_order (package, amount, plugin_id, order_id, token, state, created_at)
    VALUES ('${FREE_APP}', 77, 'one.plugin', 'GPA.3', 'plugin-token', 0, '2026-01-02 00:00:00')`);
  expect(await link('ann', PLUGIN)).toEqual(['linked']);
  expect(db.prepare('SELECT user_id, amount, created_at FROM purchase_order').all()).toEqual([
    { user_id: 50, amount: 77, created_at: '2026-01-02 00:00:00' },
  ]);
});

it('does not guess when two plugins share a product', async () => {
  addPlugin('two.plugin', 'plugin_1');
  expect(await link('ann', PLUGIN)).toEqual(['refused']);
  db.exec(
    `INSERT INTO purchase_order (package, amount, plugin_id, order_id, token, state) VALUES ('${FREE_APP}', 100, 'two.plugin', 'GPA.3', 'plugin-token', 0)`,
  );
  expect(await link('ann', PLUGIN)).toEqual(['linked']);
});

it('finds the order of a shared product after Google Play gave the purchase a new token', async () => {
  addPlugin('two.plugin', 'plugin_1');
  db.exec(
    `INSERT INTO purchase_order (package, amount, plugin_id, order_id, token, state) VALUES ('${FREE_APP}', 100, 'two.plugin', 'GPA.3', 'old', 0)`,
  );
  expect(await link('ann', PLUGIN)).toEqual(['linked']);
  expect(db.prepare('SELECT plugin_id, user_id, token FROM purchase_order').all()).toEqual([
    { plugin_id: 'two.plugin', user_id: 50, token: 'plugin-token' },
  ]);
  expect(await link('bob', PLUGIN)).toEqual(['taken']);
});

it.each([
  ['pending', { purchaseState: 2 }, 'pending'],
  ['cancelled or refunded', { purchaseState: 1 }, 'refused'],
])('does not link what is %s', async (_name, change, status) => {
  for (const token of ['pro-token', 'plugin-token']) Object.assign(purchases[token], change);
  expect(await link('ann', PRO, PLUGIN)).toEqual([status, status]);
  expect([hasPro(50), buyer()]).toEqual([false, undefined]);
});

it('does not link Pro that was refunded and kept, or without an order', async () => {
  orders['GPA.1'].state = 'REFUNDED';
  purchases['pro-token-2'].orderId = undefined;
  expect(await link('ann', PRO, { ...PRO, token: 'pro-token-2' })).toEqual(['refused', 'refused']);
  expect(hasPro(50)).toBe(false);
});

it('refuses what is made up, and goes on with the others', async () => {
  const broken = [
    null,
    {},
    { ...PRO, token: 'made-up' },
    { ...PLUGIN, token: 'made-up' },
    { ...PRO, token: { $ne: 1 } },
    { ...PRO, package: 'com.example' },
    { ...PRO, store: 'toString' },
    { ...PLUGIN, store: 'app_store' },
    { ...PLUGIN, productId: 'plugin_9' },
    // A cheap plugin must not unlock Pro.
    { ...PLUGIN, productId: 'acode_pro_new' },
  ];
  expect(await link('ann', ...broken, PLUGIN)).toEqual([...broken.map(() => 'refused'), 'linked']);
  expect(hasPro(50)).toBe(false);
});

it('asks the app to try again if Google Play can’t be reached', async () => {
  getPurchase.mockRejectedValue(Object.assign(new Error('secret pro-token'), { status: 500, code: 500 }));
  expect(await link('ann', PRO, PLUGIN)).toEqual(['unavailable', 'unavailable']);
  expect(console.error).toHaveBeenCalledTimes(2);
});

describe('after a refund', () => {
  it('takes Pro away and tells the person', async () => {
    await link('ann', PRO);
    await refund({ orderId: 'GPA.1', purchaseToken: 'pro-token' });
    expect(hasPro(50)).toBe(false);
    expect(sendEmail).toHaveBeenCalledExactlyOnceWith('ann@example.com', 'Ann', 'Acode Pro was removed from your account', expect.any(String));
    // Google sends some notifications twice.
    await refund({ orderId: 'GPA.1', purchaseToken: 'pro-token' });
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('keeps Pro until the last purchase is refunded', async () => {
    await link('ann', PRO, { ...PRO, token: 'pro-token-2' });
    await refund({ orderId: 'GPA.1' });
    expect(hasPro(50)).toBe(true);
    expect(sendEmail).not.toHaveBeenCalled();
    await refund({ orderId: 'GPA.2' });
    expect(hasPro(50)).toBe(false);
  });

  it('keeps Pro that was also paid for on the website, and the other way round', async () => {
    const User = load('entities/user.js');
    db.exec("UPDATE user SET acode_pro = 1, pro_purchase_token = 'pay_1' WHERE id IN (50)");
    db.exec("UPDATE user SET acode_pro = 1, pro_purchase_token = 'pay_2' WHERE id IN (51)");
    await link('ann', PRO);
    await refund({ orderId: 'GPA.1' });
    expect(hasPro(50)).toBe(true);
    User.removeWebsitePro('pay_1');
    expect(hasPro(50)).toBe(false);

    await link('bob', { ...PRO, token: 'pro-token-2' });
    User.removeWebsitePro('pay_2');
    expect(hasPro(51)).toBe(true);
    await refund({ orderId: 'GPA.2' });
    expect(hasPro(51)).toBe(false);
  });

  it('keeps Pro that was paid for on the website without a payment id', async () => {
    db.exec("UPDATE user SET acode_pro = 1, pro_purchased_at = '2025-05-05' WHERE id = 50");
    await link('ann', PRO);
    expect(load('entities/proLinkRequest.js').list('approved')).toMatchObject([{ pro_purchases: 2 }]);
    await refund({ orderId: 'GPA.1' });
    expect(hasPro(50)).toBe(true);
  });

  it('keeps Pro that was paid for on the website after the app had linked a purchase', async () => {
    const ensurePurchaseOwnership = load('lib/ensurePurchaseOwnership.js');
    const website = () => db.prepare('SELECT pro_purchase_token FROM user WHERE id = 50').pluck().get();
    payment = { notes: { type: 'acode_pro', userId: '50' } };
    await link('ann', PRO);
    await ensurePurchaseOwnership('order_1', null);
    expect(website()).toBeNull();
    await ensurePurchaseOwnership('order_1', 'pay_1');
    await ensurePurchaseOwnership('order_2', 'pay_2');
    expect(website()).toBe('pay_1');
    await refund({ orderId: 'GPA.1' });
    expect(hasPro(50)).toBe(true);
  });

  it('notices a refund of the paid app, which Google doesn’t report, and goes on after an app that can’t be listed', async () => {
    const PAID_APP = 'com.foxdebug.acode';
    const receipt = { type: 'image/webp', content: Buffer.from('x') };
    const ProLinkRequest = load('entities/proLinkRequest.js');
    ProLinkRequest.add({
      userId: 50,
      store: 'google_play',
      orderId: 'GPA.7',
      purchaseId: 'GPA.7',
      purchasedAt: '2026-01-02',
      packageName: PAID_APP,
      receipt,
    });
    ProLinkRequest.approve(1, null);
    await link('bob', PRO);
    const list = vi.fn(async ({ packageName }) => {
      if (packageName === PAID_APP) throw new Error('down');
      return { data: { voidedPurchases: [{ orderId: 'GPA.1' }] } };
    });
    const check = () => load('lib/refundPurchase.js').refundMissed({ purchases: { voidedpurchases: { list } } });
    orders['GPA.7'] = { orderId: 'GPA.7', state: 'PROCESSED' };
    await expect(check()).rejects.toThrow('The refunds of com.foxdebug.acode can’t be listed.');
    expect([hasPro(50), hasPro(51)]).toEqual([true, false]);
    // Unknown is not the same as refunded.
    orders['GPA.7'] = undefined;
    await expect(check()).rejects.toThrow();
    expect(hasPro(50)).toBe(true);
    orders['GPA.7'] = { orderId: 'GPA.7', state: 'REFUNDED' };
    await expect(check()).rejects.toThrow();
    expect(hasPro(50)).toBe(false);
  });

  it('keeps Pro from a store when the order check finds a refund of the website payment', async () => {
    db.exec("UPDATE user SET acode_pro = 1, pro_purchase_token = 'pay_1', pro_purchased_at = '2026-12-01' WHERE id IN (50, 51)");
    db.exec("UPDATE user SET pro_purchase_token = 'pay_2' WHERE id = 51");
    await link('ann', PRO);
    load('entities/razorpayOrder.js');
    load('entities/sponsor.js');
    db.exec(`INSERT INTO razorpay_order (user_id, product_type, razorpay_order_id, razorpay_payment_id, amount, amount_inr, currency, status)
      VALUES (50, 'acode_pro', 'order_1', 'pay_1', 1, 1, 'INR', 'paid'), (51, 'acode_pro', 'order_2', 'pay_2', 1, 1, 'INR', 'paid')`);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await load('lib/updateRazorpayOrders.js')();
    expect([hasPro(50), hasPro(51)]).toEqual([true, false]);
    expect(db.prepare('SELECT pro_purchase_token FROM user WHERE id = 50').pluck().get()).toBeNull();
  });

  it('takes a plugin away, unless Google lets the person keep it', async () => {
    await link('ann', PLUGIN);
    await refund({ orderId: 'GPA.3', purchaseToken: 'plugin-token' });
    expect(buyer().state).toBe(0);
    purchases['plugin-token'].purchaseState = 1;
    await refund({ orderId: 'GPA.3', purchaseToken: 'plugin-token' });
    expect(buyer().state).toBe(1);
    expect(await link('ann', PLUGIN)).toEqual(['refused']);
  });

  it('goes through all pages of missed refunds, also after one that fails', async () => {
    await link('ann', PRO, PLUGIN);
    getPurchase.mockRejectedValue(new Error('down'));
    const list = vi.fn(async ({ packageName, token }) => {
      if (packageName !== FREE_APP) return { data: {} };
      return token
        ? { data: { voidedPurchases: [{ orderId: 'GPA.1', purchaseToken: 'pro-token' }] } }
        : { data: { voidedPurchases: [{ orderId: 'GPA.3', purchaseToken: 'plugin-token' }], tokenPagination: { nextPageToken: 'next' } } };
    });
    const publisher = { purchases: { products: { get: getPurchase }, voidedpurchases: { list } } };
    await expect(load('lib/refundPurchase.js').refundMissed(publisher)).rejects.toThrow('1 refunds');
    expect(hasPro(50)).toBe(false);
  });
});

it('does not undo it when an admin removed the purchase, but another account can link it', async () => {
  await link('ann', PRO);
  const ProLinkRequest = load('entities/proLinkRequest.js');
  const admin = db.prepare("SELECT id FROM user WHERE role = 'admin'").pluck().get();
  ProLinkRequest.remove(ProLinkRequest.list('approved')[0].id, 'It is of Bob', admin);
  expect(await link('ann', PRO)).toEqual(['refused']);
  expect(await link('bob', PRO)).toEqual(['linked']);
});

it('approves a request that waits for a review, but not the one of someone else', async () => {
  const ProLinkRequest = load('entities/proLinkRequest.js');
  ProLinkRequest.add({
    userId: 50,
    store: 'google_play',
    orderId: 'GPA.1',
    purchaseId: 'GPA.1',
    purchasedAt: '2026-01-02',
    receipt: { type: 'image/webp', content: Buffer.from('x') },
  });
  // Nobody has it yet, so the app sends it again later.
  expect(await link('bob', PRO)).toEqual(['pending']);
  expect(await link('ann', PRO)).toEqual(['linked']);
  expect(ProLinkRequest.countPending()).toBe(0);
  expect(hasPro(50)).toBe(true);
});

it('frees the purchases of a deleted account', async () => {
  load('entities/appAuthCode.js');
  load('entities/otp.js');
  load('entities/paymentMethod.js');
  load('entities/sponsor.js');
  await link('ann', PRO, PLUGIN);
  await load('entities/user.js').delete(['id', 50]);
  expect(await link('bob', PRO, PLUGIN)).toEqual(['linked', 'linked']);
});

describe('orders that were saved before', () => {
  const add = (values = {}) => {
    const row = { package: FREE_APP, amount: 77, plugin_id: 'one.plugin', order_id: 'GPA.3', token: 'plugin-token', state: 0, ...values };
    db.prepare(`INSERT INTO purchase_order (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(Object.values(row));
  };
  const migrate = () => load('migrations/024_prepare_purchase_links.js').up(db);
  /** As the download and the lists of an account look for its plugins. */
  const owned = () => {
    const Order = load('entities/purchaseOrder.js');
    return Order.for('internal').get(
      [Order.ORDER_ID],
      [
        [Order.USER_ID, 50],
        [Order.STATE, Order.STATE_PURCHASED],
      ],
    );
  };

  it('finds an old one after it was linked, and its refund, in a database with text states', async () => {
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'purchase_order' AND type = 'table'").pluck().get();
    expect(sql).toMatch(/state INTEGER/);
    db.exec(`DROP TABLE purchase_order; ${sql.replace('state INTEGER', 'state TEXT')}`);
    db.exec(`INSERT INTO purchase_order (package, amount, plugin_id, order_id, token, state)
      VALUES ('${FREE_APP}', 77, 'one.plugin', 'GPA.3', 'plugin-token', '0'), ('${FREE_APP}', 0, 'one.plugin', 'GPA.4', 'other', '1')`);
    migrate();
    expect(await link('ann', PLUGIN)).toEqual(['linked']);
    expect(await owned()).toEqual([{ order_id: 'GPA.3' }]);
    purchases['plugin-token'].purchaseState = 1;
    await refund({ orderId: 'GPA.3', purchaseToken: 'plugin-token' });
    expect(await owned()).toEqual([]);
    expect(db.prepare("SELECT state FROM purchase_order WHERE order_id = 'GPA.4'").pluck().get()).toBe('1');
  });

  it('releases the ones of accounts that were deleted before', async () => {
    add({ user_id: 51 });
    migrate();
    expect(await link('ann', PLUGIN)).toEqual(['taken']);
    db.exec("UPDATE user SET role = 'deleted' WHERE id = 51");
    migrate();
    expect(await link('ann', PLUGIN)).toEqual(['linked']);
  });

  it('links one without an order id, and doesn’t save it again with a new token', async () => {
    add({ order_id: null });
    expect(await link('ann', PLUGIN)).toEqual(['linked']);
    purchases['new-token'] = { ...purchases['plugin-token'] };
    expect(await link('ann', { ...PLUGIN, token: 'new-token' })).toEqual(['linked']);
    expect(await link('bob', { ...PLUGIN, token: 'new-token' })).toEqual(['taken']);
    expect(db.prepare('SELECT user_id, amount, order_id FROM purchase_order').all()).toEqual([{ user_id: 50, amount: 77, order_id: 'GPA.3' }]);
  });

  it.each([
    ['cancelled', { state: 1 }, 'refused'],
    ['of another account', { user_id: 51 }, 'taken'],
    ['of another plugin with the same product', { plugin_id: 'two.plugin' }, 'refused'],
  ])('knows one with a new token that is %s', async (_name, change, status) => {
    addPlugin('two.plugin', 'plugin_2');
    add({ token: 'old-token', ...change });
    expect(await link('ann', PLUGIN)).toEqual([status]);
  });
});

it('links nothing to an account that is deleted meanwhile', async () => {
  for (const name of ['appAuthCode', 'otp', 'paymentMethod', 'sponsor']) load(`entities/${name}.js`);
  const answer = getPurchase.getMockImplementation();
  for (const purchase of [PLUGIN, PRO]) {
    db.exec(`UPDATE user SET role = 'user', email = 'ann@example.com' WHERE id = 50;
      INSERT OR REPLACE INTO login (user_id, token, type, expired_at) VALUES (50, 'ann', 'app', '2999-01-01')`);
    getPurchase.mockImplementationOnce(async (...args) => {
      await load('entities/user.js').delete(['id', 50]);
      return answer(...args);
    });
    expect(await link('ann', purchase)).toEqual(['refused']);
  }
  expect(hasPro(50)).toBe(false);
  expect(await link('bob', PRO, PLUGIN)).toEqual(['linked', 'linked']);
});

it('asks the app to try again if the server can’t sign in to Google, or the order isn’t there yet', async () => {
  const config = { url: new URL('https://oauth2.googleapis.com/token') };
  getPurchase.mockRejectedValue(Object.assign(new Error('invalid_grant'), { status: 400, code: 400, config }));
  expect(await link('ann', PRO, PLUGIN)).toEqual(['unavailable', 'unavailable']);
  getPurchase.mockResolvedValue({ data: purchases['pro-token'] });
  orders['GPA.1'] = undefined;
  expect(await link('ann', PRO)).toEqual(['unavailable']);
});

it('keeps a waiting request in sight and records it too, although the app linked another purchase', async () => {
  const ProLinkRequest = load('entities/proLinkRequest.js');
  const request = { userId: 50, store: 'google_play', purchasedAt: '2026-01-02', receipt: { type: 'image/webp', content: Buffer.from('x') } };
  const add = (id) => ProLinkRequest.add({ ...request, orderId: id, purchaseId: id });
  add('GPA.1');
  expect(await link('ann', { ...PRO, token: 'pro-token-2' })).toEqual(['linked']);
  expect(ProLinkRequest.latestOf(50)).toMatchObject({ order_id: 'GPA.1', status: 'pending' });
  await refund({ orderId: 'GPA.2' });
  expect(hasPro(50)).toBe(false);
  expect(() => add('GPA.9')).toThrow('You already have a request waiting');

  await link('ann', { ...PRO, token: 'pro-token-2' });
  ProLinkRequest.approve(ProLinkRequest.latestOf(50).id, null);
  await refund({ orderId: 'GPA.2' });
  expect(hasPro(50)).toBe(true);
  await refund({ orderId: 'GPA.1' });
  expect(hasPro(50)).toBe(false);
});

describe('App Store', () => {
  const transaction = {
    productId: 'acode_pro_new',
    bundleId: 'app.acode',
    environment: 'Production',
    transactionId: '43',
    originalTransactionId: '42',
    purchaseDate: PAID,
  };
  const purchase = (change) => ({ store: 'app_store', productId: 'acode_pro_new', token: apple.sign({ ...transaction, ...change }) });
  /** What Apple says about the purchase now. */
  const answer = (change) =>
    vi
      .spyOn(AppStoreServerAPIClient.prototype, 'getTransactionInfo')
      .mockImplementation(async () => ({ signedTransactionInfo: apple.sign({ ...transaction, ...change }) }));

  it('links Pro, next to one from Google Play', async () => {
    const lookUp = answer();
    expect(await link('ann', purchase(), PRO)).toEqual(['linked', 'linked']);
    expect(lookUp).toHaveBeenCalledWith('43');
    load('lib/refundPurchase.js').refundPro('app_store', '42');
    expect(hasPro(50)).toBe(true);
    expect(load('entities/proLinkRequest.js').list('approved')).toMatchObject([{ store: 'google_play', pro_purchases: 1 }]);
  });

  it.each([
    ['was refunded since the app got it', {}, { revocationDate: PAID + 1 }],
    ['is shared by the family', {}, { inAppOwnershipType: 'FAMILY_SHARED' }],
    ['is something else', { productId: 'gold' }, { productId: 'gold' }],
    ['is of another app', { bundleId: 'com.example' }, {}],
  ])('refuses a purchase that %s', async (_name, sent, now) => {
    answer(now);
    expect(await link('ann', purchase(sent))).toEqual(['refused']);
    expect(hasPro(50)).toBe(false);
  });

  it('refuses a purchase that Apple did not sign', async () => {
    const lookUp = answer();
    const [header, , signature] = purchase().token.split('.');
    const forged = [header, Buffer.from(JSON.stringify({ ...transaction, transactionId: '44' })).toString('base64url'), signature].join('.');
    expect(await link('ann', { ...purchase(), token: forged }, { ...purchase(), token: 'nonsense' })).toEqual(['refused', 'refused']);
    expect(lookUp).not.toHaveBeenCalled();
  });

  it.each(['error', 'html', 'tryLater'])('asks the app to try again while Apple’s certificates can’t be checked (%s)', async (status) => {
    answer();
    apple.ocsp.answer = status;
    expect(await link('ann', purchase())).toEqual(['unavailable']);
    apple.ocsp.answer = 'good';
    expect(await link('ann', purchase())).toEqual(['linked']);
  });

  it('links test purchases only for admins', async () => {
    const sandbox = { environment: 'Sandbox' };
    answer(sandbox);
    expect(await link('ann', purchase(sandbox))).toEqual(['refused']);
    expect(await link('admin', purchase(sandbox))).toEqual(['linked']);
  });

  it('asks the app to try again if Apple can’t be reached', async () => {
    vi.spyOn(AppStoreServerAPIClient.prototype, 'getTransactionInfo').mockRejectedValue(new Error('down'));
    expect(await link('ann', purchase())).toEqual(['unavailable']);
  });
});
