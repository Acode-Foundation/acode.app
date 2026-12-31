import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import { Router } from 'express';
import JSZip from 'jszip';
import moment from 'moment';
import * as apiKeyLib from '../../server/lib/apiKey';
import escapeHtml from '../../server/lib/escapeHtml';
import * as googlePurchaseLib from '../../server/lib/googlePurchase';
import * as pluginSearch from '../../server/lib/pluginSearch';
import * as repositoryUrl from '../../shared/repositoryUrl';
import loadNotifyByEmail from './fixtures/loadNotifyByEmail';
import createLocalLock from './fixtures/localLock.cjs';

const filename = path.resolve(import.meta.dirname, '../../server/apis/plugin.js');
const source = fs.readFileSync(filename, 'utf8');
const saveFilename = path.resolve(import.meta.dirname, '../../server/lib/saveGooglePurchase.js');
const saveSource = fs.readFileSync(saveFilename, 'utf8');
const paidPlugin = { id: 'test.plugin', sku: 'plugin_test', price: 100, user_id: 2, status: 1, status_text: 'approved' };
let plugin;
let order;
let download;
let helpers;
let googlePurchase;
let razorpayPayment;
let router;
let apiKeyAuth;
let sendEmail;
let apiKeyEntity;
let checkGooglePurchaseAccounting;
let finishLookup;
let purchaseLookupLimiter;
let accountPurchaseLookupLimiter;

beforeEach(() => {
  checkGooglePurchaseAccounting = vi.fn().mockResolvedValue();
  apiKeyAuth = null;
  finishLookup = vi.fn();
  purchaseLookupLimiter = vi.fn(async () => finishLookup);
  accountPurchaseLookupLimiter = vi.fn(async () => finishLookup);
  sendEmail = vi.fn().mockResolvedValue();
  apiKeyEntity = { addPlugin: vi.fn().mockReturnValue(true) };
  plugin = {
    ID: 'id',
    NAME: 'name',
    PRICE: 'price',
    AUTHOR: 'author',
    USER_ID: 'user_id',
    STATUS: 'status',
    SUPPORTED_EDITOR: 'supported_editor',
    DOWNLOADS: 'downloads',
    STATUS_PENDING: 0,
    STATUS_APPROVED: 1,
    STATUS_REJECTED: 2,
    STATUS_DELETED: 3,
    get minColumns() {
      return ['id', 'price'];
    },
    get: vi.fn().mockImplementation(async () => [{ ...paidPlugin }]),
    increment: vi.fn(),
    count: vi.fn().mockResolvedValue(4),
  };
  order = {
    ID: 'id',
    TOKEN: 'token',
    ORDER_ID: 'order_id',
    CREATED_AT: 'created_at',
    PROVIDER: 'provider',
    PACKAGE: 'package',
    USER_ID: 'user_id',
    PLUGIN_ID: 'plugin_id',
    STATE: 'state',
    AMOUNT: 'amount',
    STATE_PURCHASED: 0,
    STATE_CANCELED: 1,
    STATE_PENDING: 2,
    PROVIDER_RAZORPAY: 'razorpay',
    PROVIDER_GOOGLE_PLAY: 'google_play',
    for() {
      return this;
    },
    get: vi.fn().mockResolvedValue([]),
    insert: vi.fn(),
    update: vi.fn(),
  };
  download = {
    CLIENT_IP: 'client_ip',
    PLUGIN_ID: 'plugin_id',
    DEVICE_ID: 'device_id',
    PACKAGE_NAME: 'package_name',
    count: vi.fn().mockResolvedValue(0),
    get: vi.fn().mockResolvedValue([]),
    insert: vi.fn(),
  };
  helpers = {
    getLoggedInUser: vi.fn().mockResolvedValue(null),
    getWebLoggedInUser: vi.fn().mockResolvedValue(null),
    getPluginSKU: vi.fn((id) => `plugin_${id}`),
    detectUserCurrency: () => ({ code: 'USD' }),
    formatAmount: (amount) => amount.toFixed(2),
  };
  googlePurchase = vi.fn().mockResolvedValue({
    data: { purchaseState: 0, orderId: 'GPA.original', purchaseTimeMillis: String(Date.parse('2025-12-24T01:54:36Z')) },
  });
  razorpayPayment = vi.fn().mockResolvedValue({ status: 'captured' });
  const dependencies = {
    'node:crypto': {},
    'node:fs': { promises: { writeFile: vi.fn() } },
    'node:path': path,
    jszip: JSZip,
    moment,
    express: { Router },
    googleapis: { google: { androidpublisher: () => ({ purchases: { products: { get: googlePurchase } } }) } },
    '../entities/plugin': plugin,
    '../entities/user': {},
    '../entities/purchaseOrder': order,
    '../entities/download': download,
    '../entities/pluginScan': {},
    '../entities/pluginTransfer': {},
    '../entities/pluginTransferRequest': {},
    '../entities/pluginTransferRefusal': {},
    '../entities/apiKey': apiKeyEntity,
    '../entities/developerStatus': {
      suspension: () => null,
      pendingLimit: () => null,
      transferRefusal: () => null,
      unreviewedChange: () => null,
      current: () => ({ status: 'normal' }),
      NORMAL: 'normal',
      LIMITED: 'limited',
    },
    '../badWords.json': [],
    '../lib/helpers': helpers,
    '../lib/apiKeyAuth': { getApiKeyAuth: async () => apiKeyAuth },
    '../lib/apiKey': apiKeyLib,
    '../lib/razorpay': () => ({ payments: { fetch: razorpayPayment } }),
    '../lib/sendEmail': sendEmail,
    '../lib/escapeHtml': escapeHtml,
    '../lib/notifyByEmail': loadNotifyByEmail(sendEmail),
    '../lib/exchangeRates': { convertPrice: async (amount) => ({ amount: amount / 10, currency: 'USD', symbol: '$' }) },
    '../lib/googlePurchase': googlePurchaseLib,
    '../lib/saveGooglePurchase': loadSaveGooglePurchase(),
    '../lib/modeRegex': {},
    '../lib/pluginScanner': { fileInDir: (dir, name) => path.join(dir, name) },
    '../lib/processLock': { createProcessLock: createLocalLock },
    // No interrupted publishes, and no plugin added while a submission waited.
    '../lib/db': { prepare: () => ({ get: () => undefined, all: () => [] }), transaction: (run) => ({ immediate: run }) },
    '../lib/log': () => ({ warn() {}, error() {} }),
    '../lib/earningsReview': { list: async () => [] },
    '../lib/updateEarnings': { isRunning: () => false },
    '../lib/pluginOwnership': { periods: (_userId, ids) => ({ whole: ids, partial: [] }) },
    '../lib/pluginLicense': { LICENSES: [], normalizeLicense: (license) => license },
    '../lib/pluginSearch': pluginSearch,
    '../../shared/repositoryUrl': repositoryUrl,
    '../lib/rateLimits': {
      pluginUploadLimiter: (_req, _res, next) => next(),
      pluginAdminLimiter: (_req, _res, next) => next(),
      pluginScanReadLimiter: (_req, _res, next) => next(),
      pluginTransferLimiter: (_req, _res, next) => next(),
      purchaseLookupLimiter: (...args) => purchaseLookupLimiter(...args),
      accountPurchaseLookupLimiter: (...args) => accountPurchaseLookupLimiter(...args),
    },
  };
  const module = { exports: {} };
  // Load the real routes, but prohibit any unmocked import from opening the app database or contacting a provider.
  vm.runInNewContext(
    source,
    {
      module,
      URL,
      __dirname: path.dirname(filename),
      process: { env: { HOST: 'https://acode.app' } },
      require(name) {
        if (!(name in dependencies)) throw new Error(`Unmocked dependency: ${name}`);
        return dependencies[name];
      },
    },
    { filename },
  );
  router = module.exports;
});

function loadSaveGooglePurchase() {
  const dependencies = {
    '../entities/purchaseOrder': order,
    './checkGooglePurchaseAccounting': checkGooglePurchaseAccounting,
    './googlePurchase': googlePurchaseLib,
  };
  const module = { exports: {} };
  vm.runInNewContext(saveSource, { module, require: (name) => dependencies[name] }, { filename: saveFilename });
  return module.exports;
}

async function request(routePath, { params = {}, query = {}, headers = {}, body = {}, left = false } = {}) {
  const req = { params, query, headers, body, ip: '127.0.0.1', socket: { destroyed: left } };
  const res = { statusCode: 200, send: vi.fn(), sendFile: vi.fn(), vary: vi.fn(), set: vi.fn() };
  res.status = vi.fn((code) => {
    res.statusCode = code;
    return res;
  });
  const route = router.stack.find((layer) => layer.route?.path === routePath).route;
  await route.stack[0].handle(req, res);
  return res;
}

const downloadPlugin = (query = {}) => request('/download/:id', { params: { id: paidPlugin.id }, query });
const getPlugin = (query = {}) => request('{/:pluginId}', { params: { pluginId: paidPlugin.id }, query });

function expectNoPurchaseActivity() {
  expect(order.get).not.toHaveBeenCalled();
  expect(order.insert).not.toHaveBeenCalled();
  expect(order.update).not.toHaveBeenCalled();
  expect(googlePurchase).not.toHaveBeenCalled();
  expect(razorpayPayment).not.toHaveBeenCalled();
}

describe('paid plugin download access', () => {
  it.each(['web', 'app'])('allows a %s admin without a purchase or token and records the download', async (authType) => {
    helpers.getLoggedInUser.mockResolvedValue({ id: 9, isAdmin: true, authType });
    const res = await downloadPlugin({ device: 'test-device', package: 'com.foxdebug.acode' });

    expect(res.statusCode).toBe(200);
    expect(res.sendFile).toHaveBeenCalledExactlyOnceWith(path.resolve(path.dirname(filename), '../../data/plugins/test.plugin.zip'));
    expectNoPurchaseActivity();
    expect(download.insert).toHaveBeenCalledWith(
      ['plugin_id', paidPlugin.id],
      ['device_id', 'test-device'],
      ['client_ip', '127.0.0.1'],
      ['package_name', 'com.foxdebug.acode'],
    );
    expect(plugin.increment).toHaveBeenCalledWith('downloads', 1, ['id', paidPlugin.id]);
  });

  it.each(['web', 'app'])('does not let a canceled purchase or invalid token block a %s admin', async (authType) => {
    helpers.getLoggedInUser.mockResolvedValue({ id: 9, isAdmin: true, authType });
    order.get.mockResolvedValue([{ id: 10, state: order.STATE_CANCELED }]);
    const res = await downloadPlugin({ token: 'invalid', package: 'com.foxdebug.acode' });
    expect(res.sendFile).toHaveBeenCalledOnce();
    expectNoPurchaseActivity();
  });

  it('allows an admin to download an unpublished package', async () => {
    helpers.getLoggedInUser.mockResolvedValue({ id: 9, isAdmin: true, authType: 'app' });
    plugin.get.mockResolvedValue([{ ...paidPlugin, status: 0, status_text: 'pending' }]);
    expect((await downloadPlugin()).sendFile).toHaveBeenCalledOnce();
  });

  it.each([null, { id: 3, authType: 'app' }, { id: 2, authType: 'web' }])('rejects unpaid non-admin access for %j', async (user) => {
    helpers.getLoggedInUser.mockResolvedValue(user);
    const res = await downloadPlugin({ isAdmin: 'true' });
    expect(res.statusCode).toBe(403);
    expect(res.sendFile).not.toHaveBeenCalled();
    expect(order.insert).not.toHaveBeenCalled();
  });

  it.each(['razorpay', 'google_play'])('retains verification of a valid user-linked %s purchase', async (provider) => {
    helpers.getLoggedInUser.mockResolvedValue({ id: 3, authType: 'app' });
    order.get.mockResolvedValue([{ id: 10, token: 'valid', provider, package: 'com.foxdebug.acode' }]);
    expect((await downloadPlugin()).sendFile).toHaveBeenCalledOnce();
    expect(provider === 'razorpay' ? razorpayPayment : googlePurchase).toHaveBeenCalledOnce();
    expect(order.update).not.toHaveBeenCalled();
  });

  it('still rejects and cancels a revoked user-linked purchase', async () => {
    helpers.getLoggedInUser.mockResolvedValue({ id: 3, authType: 'app' });
    order.get.mockResolvedValue([{ id: 10, token: 'revoked', provider: 'razorpay' }]);
    razorpayPayment.mockResolvedValue({ status: 'refunded' });
    const res = await downloadPlugin();
    expect(res.statusCode).toBe(403);
    expect(res.sendFile).not.toHaveBeenCalled();
    expect(order.update).toHaveBeenCalledWith(
      [
        ['state', 1],
        ['amount', 0],
      ],
      ['id', 10],
    );
  });

  it('uses the other purchase if the first of two was refunded', async () => {
    helpers.getLoggedInUser.mockResolvedValue({ id: 3, authType: 'app' });
    const orders = [
      { id: 7, provider: 'razorpay', token: 'refunded' },
      { id: 8, provider: 'google_play', token: 'valid', package: 'com.foxdebug.acode' },
    ];
    order.get.mockResolvedValue(orders);
    razorpayPayment.mockResolvedValue({ status: 'refunded' });
    const res = await downloadPlugin();
    expect(res.sendFile).toHaveBeenCalledOnce();
    expect(order.update).toHaveBeenCalledExactlyOnceWith(
      [
        ['state', 1],
        ['amount', 0],
      ],
      ['id', 7],
    );
  });

  it.each([
    ['a header', { query: {}, headers: { 'x-purchase-token': 'valid' } }],
    ['the URL, as released versions of the app do', { query: { token: 'valid' }, headers: {} }],
  ])('validates a Google Play token from %s without a user session', async (_name, { query, headers }) => {
    const res = await request('/download/:id', {
      params: { id: paidPlugin.id },
      query: { ...query, package: 'com.foxdebug.acode' },
      headers,
    });
    expect(res.sendFile).toHaveBeenCalledOnce();
    expect(googlePurchase).toHaveBeenCalledWith({ packageName: 'com.foxdebug.acode', productId: paidPlugin.sku, token: 'valid' }, expect.anything());
    expect(order.insert).toHaveBeenCalledOnce();
    expect(order.insert.mock.calls[0]).toEqual(expect.arrayContaining([['order_id', 'GPA.original']]));
  });

  it.each(['order', 'download'])('includes a late restore via %s in the registration month, not the closed sale month', async (route) => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE purchase_order (
        id INTEGER PRIMARY KEY, plugin_id TEXT, token TEXT UNIQUE, package TEXT,
        amount REAL, state INTEGER, provider TEXT, order_id TEXT UNIQUE,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`);
      order.insert.mockImplementation(async (...columns) => {
        db.prepare(`INSERT INTO purchase_order (${columns.map(([column]) => column).join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(
          ...columns.map(([, value]) => value),
        );
      });
      const res =
        route === 'order'
          ? await request('/order', { body: { id: paidPlugin.id, token: 'restored', package: 'com.foxdebug.acode' } })
          : await downloadPlugin({ token: 'restored', package: 'com.foxdebug.acode' });
      expect(res.statusCode).toBe(200);
      const payable = db
        .prepare(
          "SELECT * FROM purchase_order WHERE created_at >= date('now', 'start of month') AND created_at < date('now', 'start of month', '+1 month')",
        )
        .all();
      expect(payable).toHaveLength(1);
      expect(payable[0]).toMatchObject({ order_id: 'GPA.original', state: 0, amount: 100 });
      expect(order.insert.mock.calls[0].some(([column]) => column === 'created_at')).toBe(false);
    } finally {
      db.close();
    }
  });

  it('omits empty order IDs for multiple pending Google purchases', async () => {
    googlePurchase.mockResolvedValue({ data: { purchaseState: 2, orderId: '' } });
    for (const token of ['pending-one', 'pending-two']) {
      const res = await request('/order', { body: { id: paidPlugin.id, token, package: 'com.foxdebug.acode' } });
      expect(res.statusCode).toBe(200);
      expect(res.send).toHaveBeenCalledWith({ success: true, pending: true, message: 'Payment is pending.' });
    }
    for (const columns of order.insert.mock.calls) {
      expect(columns.some(([column]) => column === 'order_id' || column === 'created_at')).toBe(false);
    }
  });

  it.each(['order', 'download'])('restores a replacement token via %s without needing the current price', async (route) => {
    plugin.get.mockResolvedValue([{ ...paidPlugin, price: route === 'download' ? 'unavailable' : undefined }]);
    order.get
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 10, order_id: 'GPA.original', plugin_id: paidPlugin.id, provider: 'google_play', token: 'old', state: 0, user_id: null },
      ]);
    const res =
      route === 'order'
        ? await request('/order', { body: { id: paidPlugin.id, token: 'replacement', package: 'com.foxdebug.acode' } })
        : await downloadPlugin({ token: 'replacement', package: 'com.foxdebug.acode' });
    expect(res.statusCode).toBe(200);
    if (route === 'download') expect(res.sendFile).toHaveBeenCalledOnce();
    expect(order.insert).not.toHaveBeenCalled();
    expect(order.get).toHaveBeenLastCalledWith(['order_id', 'GPA.original']);
    expect(order.update).toHaveBeenCalledWith(
      [['token', 'replacement']],
      [
        ['id', 10],
        ['user_id', null],
        ['token', 'old'],
        ['state', 0],
      ],
    );
  });

  it('recovers when the same Google order is inserted concurrently', async () => {
    order.get
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 10, order_id: 'GPA.original', plugin_id: paidPlugin.id, provider: 'google_play', token: 'old', state: 0, user_id: null },
      ]);
    order.insert.mockRejectedValue(Object.assign(new Error('Duplicate order'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }));
    const res = await request('/order', { body: { id: paidPlugin.id, token: 'replacement', package: 'com.foxdebug.acode' } });
    expect(res.statusCode).toBe(200);
    expect(order.insert).toHaveBeenCalledOnce();
    expect(order.update.mock.calls[0][0]).toEqual([['token', 'replacement']]);
  });

  it('rejects a new purchase without a current price before insertion', async () => {
    plugin.get.mockResolvedValue([{ ...paidPlugin, price: undefined }]);
    const res = await request('/order', { body: { id: paidPlugin.id, token: 'new', package: 'com.foxdebug.acode' } });
    expect(res.statusCode).toBe(403);
    expect(order.insert).not.toHaveBeenCalled();
    expect(order.update).not.toHaveBeenCalled();
  });

  it.each([null, 3])('persists a replacement token for an unowned or same-account order (owner %s)', async (userId) => {
    helpers.getLoggedInUser.mockResolvedValue({ id: 3, authType: 'app' });
    order.insert.mockRejectedValue(Object.assign(new Error('Duplicate order'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }));
    order.get
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 10, order_id: 'GPA.original', plugin_id: paidPlugin.id, provider: 'google_play', token: 'old', state: 0, user_id: userId },
      ]);
    const res = await request('/order', { body: { id: paidPlugin.id, token: 'replacement', package: 'com.foxdebug.acode' } });
    expect(res.statusCode).toBe(200);
    expect(order.update.mock.calls[0][0]).toEqual(
      userId === null
        ? [
            ['token', 'replacement'],
            ['user_id', 3],
          ]
        : [['token', 'replacement']],
    );
  });

  it.each([null, { id: 4, authType: 'app' }])('never transfers another account’s order or token to %j', async (user) => {
    helpers.getLoggedInUser.mockResolvedValue(user);
    order.insert.mockRejectedValue(Object.assign(new Error('Duplicate order'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }));
    order.get
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 10, order_id: 'GPA.original', plugin_id: paidPlugin.id, provider: 'google_play', token: 'old', state: 0, user_id: 3 },
      ]);
    const res = await request('/order', { body: { id: paidPlugin.id, token: 'replacement', package: 'com.foxdebug.acode' } });
    expect(res.statusCode).toBe(200);
    expect(order.update).not.toHaveBeenCalled();
  });

  it('rejects a duplicate Google order belonging to a different plugin', async () => {
    order.insert.mockRejectedValue(Object.assign(new Error('Duplicate order'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }));
    order.get.mockResolvedValueOnce([]).mockResolvedValueOnce([{ plugin_id: 'different.plugin', provider: 'google_play' }]);
    const res = await request('/order', { body: { id: paidPlugin.id, token: 'replacement', package: 'com.foxdebug.acode' } });
    expect(res.statusCode).toBe(403);
    expect(order.update).not.toHaveBeenCalled();
  });

  it('rejects a canceled token purchase before contacting Google Play', async () => {
    order.get.mockResolvedValue([{ state: order.STATE_CANCELED }]);
    const res = await downloadPlugin({ token: 'canceled', package: 'com.foxdebug.acode' });
    expect(res.statusCode).toBe(403);
    expect(res.sendFile).not.toHaveBeenCalled();
    expect(googlePurchase).not.toHaveBeenCalled();
  });

  it('rejects a canceled Google purchase without inserting an order', async () => {
    googlePurchase.mockResolvedValue({ data: { purchaseState: 1, orderId: 'GPA.canceled' } });
    const res = await downloadPlugin({ token: 'canceled-new', package: 'com.foxdebug.acode' });
    expect(res.statusCode).toBe(403);
    expect(order.insert).not.toHaveBeenCalled();
    expect(order.update).not.toHaveBeenCalled();
  });

  it('returns a readable error if a replacement token is claimed concurrently', async () => {
    order.get
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 10, order_id: 'GPA.original', plugin_id: paidPlugin.id, provider: 'google_play', state: 0, token: 'old', user_id: null },
      ]);
    order.update.mockRejectedValue(Object.assign(new Error('table<purchase_order> sql execution failed.'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }));
    const res = await request('/order', { body: { id: paidPlugin.id, token: 'replacement', package: 'com.foxdebug.acode' } });
    expect(res.statusCode).toBe(403);
    expect(res.send.mock.calls[0][0].error).toContain('Purchase is already registered');
    expect(res.send.mock.calls[0][0].error).not.toContain('purchase_order');
  });

  it('returns a readable error on a concurrent pending insert without an order ID', async () => {
    googlePurchase.mockResolvedValue({ data: { purchaseState: 2 } });
    order.insert.mockRejectedValue(Object.assign(new Error('table<purchase_order> sql execution failed.'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }));
    const res = await request('/order', { body: { id: paidPlugin.id, token: 'pending-new', package: 'com.foxdebug.acode' } });
    expect(res.statusCode).toBe(403);
    expect(res.send.mock.calls[0][0].error).toContain('Purchase is already registered');
    expect(res.send.mock.calls[0][0].error).not.toContain('purchase_order');
  });

  it('does not let a token recorded for another plugin unlock this one', async () => {
    order.get.mockResolvedValue([{ state: order.STATE_PURCHASED, plugin_id: 'other.plugin' }]);
    const res = await downloadPlugin({ token: 'valid', package: 'com.foxdebug.acode' });
    expect(res.statusCode).toBe(403);
    expect(res.sendFile).not.toHaveBeenCalled();
    expect(googlePurchase).not.toHaveBeenCalled();
  });

  it('accepts a token recorded for this plugin', async () => {
    order.get.mockResolvedValue([{ state: order.STATE_PURCHASED, plugin_id: paidPlugin.id }]);
    const res = await downloadPlugin({ token: 'valid', package: 'com.foxdebug.acode' });
    expect(res.sendFile).toHaveBeenCalledOnce();
    expect(order.insert).not.toHaveBeenCalled();
  });

  it('retains the missing-plugin response for admins', async () => {
    helpers.getLoggedInUser.mockResolvedValue({ id: 9, isAdmin: true });
    plugin.get.mockResolvedValue([]);
    const res = await downloadPlugin();
    expect(res.statusCode).toBe(404);
    expect(res.sendFile).not.toHaveBeenCalled();
  });
});

describe('Google purchase completion', () => {
  let pending;

  beforeEach(() => {
    vi.spyOn(moment, 'now').mockReturnValue(Date.parse('2026-12-10T12:00:00Z'));
    pending = {
      id: 10,
      plugin_id: paidPlugin.id,
      provider: 'google_play',
      state: 2,
      amount: 0,
      token: 'pending',
      user_id: null,
      order_id: null,
      created_at: '2026-10-01 00:00:00',
    };
    order.get.mockImplementation(async (columns, where) => {
      const [column, value] = where || columns;
      if ((column === 'token' && value === pending.token) || column === 'order_id' || (column === 'id' && value === pending.id)) {
        return [{ ...pending }];
      }
      return [];
    });
    order.update.mockImplementation(async (columns, where) => {
      if (where.every(([column, value]) => pending[column] === value)) {
        for (const [column, value] of columns) pending[column] = value;
      }
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['download', 'order'])('promotes a validated pending purchase via %s and keeps later downloads working', async (route) => {
    const res =
      route === 'download'
        ? await downloadPlugin({ token: 'pending', package: 'com.foxdebug.acode' })
        : await request('/order', { body: { id: paidPlugin.id, token: 'pending', package: 'com.foxdebug.acode' } });
    expect(res.statusCode).toBe(200);
    expect(pending).toMatchObject({ state: 0, amount: 100, order_id: 'GPA.original', created_at: '2026-12-10 12:00:00' });
    expect(order.insert).not.toHaveBeenCalled();
    moment.now.mockReturnValue(Date.parse('2027-01-10T12:00:00Z'));
    expect((await downloadPlugin({ token: 'pending', package: 'com.foxdebug.acode' })).sendFile).toHaveBeenCalledOnce();
    expect(pending.created_at).toBe('2026-12-10 12:00:00');
  });

  it.each(['google_play', null])('promotes a replacement-token download for provider %s', async (provider) => {
    pending.provider = provider;
    order.insert.mockRejectedValue(Object.assign(new Error('Duplicate order'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }));
    expect((await downloadPlugin({ token: 'replacement', package: 'com.foxdebug.acode' })).sendFile).toHaveBeenCalledOnce();
    expect(pending).toMatchObject({ token: 'replacement', state: 0 });
    expect((await downloadPlugin({ token: 'replacement', package: 'com.foxdebug.acode' })).sendFile).toHaveBeenCalledOnce();
    expect(order.insert).not.toHaveBeenCalled();
  });

  it('does not promote a purchase still pending at Google', async () => {
    googlePurchase.mockResolvedValue({ data: { purchaseState: 2, orderId: '' } });
    const res = await downloadPlugin({ token: 'pending', package: 'com.foxdebug.acode' });
    expect(res.statusCode).toBe(403);
    expect(pending.state).toBe(2);
    expect(order.update).not.toHaveBeenCalled();
  });

  it('does not promote on a Google verification error', async () => {
    googlePurchase.mockRejectedValue(new Error('Unavailable'));
    const res = await request('/order', { body: { id: paidPlugin.id, token: 'pending', package: 'com.foxdebug.acode' } });
    expect(res.statusCode).toBe(403);
    expect(pending.state).toBe(2);
    expect(order.update).not.toHaveBeenCalled();
  });

  it('does not report a cancelled Google purchase as successfully saved', async () => {
    googlePurchase.mockResolvedValue({ data: { purchaseState: 1 } });
    const res = await request('/order', { body: { id: paidPlugin.id, token: 'pending', package: 'com.foxdebug.acode' } });
    expect(res.statusCode).toBe(403);
    expect(order.update).not.toHaveBeenCalled();
    expect(order.insert).not.toHaveBeenCalled();
  });

  it('does not promote a zeroed estimate when the plugin amount is unavailable', async () => {
    plugin.get.mockResolvedValue([{ ...paidPlugin, price: undefined }]);
    const res = await request('/order', { body: { id: paidPlugin.id, token: 'pending', package: 'com.foxdebug.acode' } });
    expect(res.statusCode).toBe(403);
    expect(order.update).not.toHaveBeenCalled();
    expect(checkGooglePurchaseAccounting).not.toHaveBeenCalled();
  });

  it.each(['order', 'download'])('holds an ambiguous historical pending purchase through %s without writes', async (route) => {
    checkGooglePurchaseAccounting.mockRejectedValue(
      Object.assign(new Error('Purchase requires an accounting review.'), {
        code: 'GOOGLE_PURCHASE_REVIEW_REQUIRED',
      }),
    );
    const res =
      route === 'order'
        ? await request('/order', { body: { id: paidPlugin.id, token: 'pending', package: 'com.foxdebug.acode' } })
        : await downloadPlugin({ token: 'pending', package: 'com.foxdebug.acode' });
    expect(res.statusCode).toBe(403);
    expect(res.send.mock.calls[0][0].error).toContain('accounting review');
    expect(order.update).not.toHaveBeenCalled();
    expect(order.insert).not.toHaveBeenCalled();
    expect(pending.state).toBe(2);
  });

  it.each(['order', 'download'])('completes a legacy pending purchase through %s when its developer is held for review', async (route) => {
    checkGooglePurchaseAccounting.mockResolvedValue({ userId: 7, year: 2026, month: 9 });
    const res =
      route === 'order'
        ? await request('/order', { body: { id: paidPlugin.id, token: 'pending', package: 'com.foxdebug.acode' } })
        : await downloadPlugin({ token: 'pending', package: 'com.foxdebug.acode' });
    expect(res.statusCode).toBe(200);
    expect(pending.state).toBe(0);
    // The hold gets Google's order ID, which the pending row did not have yet.
    expect(checkGooglePurchaseAccounting).toHaveBeenCalledWith(
      expect.objectContaining({ id: 10, order_id: 'GPA.original', created_at: '2026-10-01 00:00:00' }),
    );
  });

  it('preserves an existing pending estimate when the current price is unavailable', async () => {
    pending.amount = 80;
    plugin.get.mockResolvedValue([{ ...paidPlugin, price: undefined }]);
    const res = await request('/order', { body: { id: paidPlugin.id, token: 'pending', package: 'com.foxdebug.acode' } });
    expect(res.statusCode).toBe(200);
    expect(pending).toMatchObject({ state: 0, amount: 80 });
  });

  it.each([null, '', ' ', true, -1, 'NaN', Infinity])('rejects invalid purchase amounts %s before writes', async (price) => {
    plugin.get.mockResolvedValue([{ ...paidPlugin, price }]);
    const res = await request('/order', { body: { id: paidPlugin.id, token: 'pending', package: 'com.foxdebug.acode' } });
    expect(res.statusCode).toBe(403);
    expect(order.update).not.toHaveBeenCalled();
    expect(order.insert).not.toHaveBeenCalled();
  });

  it('normalizes a numeric-string estimate before promoting a pending purchase', async () => {
    plugin.get.mockResolvedValue([{ ...paidPlugin, price: '100.50' }]);
    const res = await request('/order', { body: { id: paidPlugin.id, token: 'pending', package: 'com.foxdebug.acode' } });
    expect(res.statusCode).toBe(200);
    expect(pending.amount).toBe(100.5);
  });

  it('does not resurrect a cancelled order through a replacement token', async () => {
    pending.state = 1;
    order.insert.mockRejectedValue(Object.assign(new Error('Duplicate order'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }));
    const res = await downloadPlugin({ token: 'replacement', package: 'com.foxdebug.acode' });
    expect(res.statusCode).toBe(403);
    expect(order.update).not.toHaveBeenCalled();
    expect(pending).toMatchObject({ state: 1, token: 'pending' });
  });

  it('does not overwrite cancellation that races Google validation', async () => {
    googlePurchase.mockImplementation(async () => {
      pending.state = 1;
      return { data: { purchaseState: 0, orderId: 'GPA.original' } };
    });
    const res = await downloadPlugin({ token: 'pending', package: 'com.foxdebug.acode' });
    expect(res.statusCode).toBe(403);
    expect(res.sendFile).not.toHaveBeenCalled();
    expect(pending.state).toBe(1);
  });
});

describe('developer order history', () => {
  it('uses the same full-month boundaries as the earnings calculation', async () => {
    helpers.getWebLoggedInUser.mockResolvedValue({ id: paidPlugin.user_id });
    const res = await request('/orders/:pluginId/:year/:month', { params: { pluginId: paidPlugin.id, year: '2026', month: '9' } });
    expect(res.statusCode).toBe(200);
    expect(order.get).toHaveBeenCalledWith(order.minColumns, [
      ['plugin_id', paidPlugin.id],
      ['created_at', '2026-10-01', '>='],
      ['created_at', '2026-11-01', '<'],
    ]);
  });
});

describe('unapproved packages', () => {
  const unapproved = (status) => ({ ...paidPlugin, price: 0, status, version: '2.0.0' });

  it.each([0, 2, 3])('are not downloadable by other users (status %s)', async (status) => {
    plugin.get.mockResolvedValue([unapproved(status)]);
    for (const user of [null, { id: 3, authType: 'app' }]) {
      helpers.getLoggedInUser.mockResolvedValue(user);
      const res = await downloadPlugin();
      expect(res.statusCode).toBe(404);
      expect(res.sendFile).not.toHaveBeenCalled();
    }
  });

  it('stay downloadable by their owner and by admins', async () => {
    plugin.get.mockResolvedValue([unapproved(0)]);
    helpers.getLoggedInUser.mockResolvedValue({ id: paidPlugin.user_id, authType: 'app' });
    expect((await downloadPlugin()).sendFile).toHaveBeenCalledOnce();
    helpers.getLoggedInUser.mockResolvedValue({ id: 9, isAdmin: true, authType: 'web' });
    expect((await downloadPlugin()).sendFile).toHaveBeenCalledOnce();
  });

  it('are not offered as updates to installed copies', async () => {
    const checkUpdate = () => request('/check-update/:id/:version', { params: { id: paidPlugin.id, version: '1.0.0' } });
    plugin.get.mockResolvedValue([unapproved(3)]);
    expect((await checkUpdate()).send).toHaveBeenCalledWith({ update: false, version: '2.0.0' });
    plugin.get.mockResolvedValue([{ ...unapproved(1) }]);
    expect((await checkUpdate()).send).toHaveBeenCalledWith({ update: true, version: '2.0.0' });
  });
});

describe('plugin install entitlement', () => {
  it.each(['web', 'app', undefined])('limits automatic admin ownership to app sessions (authType=%s)', async (authType) => {
    helpers.getLoggedInUser.mockResolvedValue({ id: 9, isAdmin: true, authType });
    const detail = await getPlugin();
    const list = await request('{/:pluginId}');
    const expected = expect.objectContaining({ owned: authType === 'app', price: '10.00', currency: 'USD', currencySymbol: '$' });
    expect(detail.send).toHaveBeenCalledWith(expected);
    expect(list.send).toHaveBeenCalledWith([expected]);
    if (authType === 'app') expectNoPurchaseActivity();
    else expect(order.get).toHaveBeenCalledTimes(2);
    expect(order.insert).not.toHaveBeenCalled();
    expect(order.update).not.toHaveBeenCalled();
  });

  it.each([
    { id: 3, authType: 'web' },
    { id: 3, authType: 'app' },
    { id: 9, isAdmin: true, authType: 'web' },
  ])('uses actual purchases for %j', async (user) => {
    helpers.getLoggedInUser.mockResolvedValue(user);
    expect((await getPlugin()).send).toHaveBeenCalledWith(expect.objectContaining({ owned: false }));
    order.get.mockResolvedValue([{ plugin_id: paidPlugin.id }]);
    expect((await getPlugin()).send).toHaveBeenCalledWith(expect.objectContaining({ owned: true }));
    expect(order.get).toHaveBeenLastCalledWith(
      ['plugin_id'],
      [
        ['user_id', user.id],
        ['plugin_id', [paidPlugin.id], 'IN'],
        ['state', 0],
      ],
    );
    expect((await request('{/:pluginId}')).send).toHaveBeenCalledWith([expect.objectContaining({ owned: true })]);
    expect(order.insert).not.toHaveBeenCalled();
    expect(order.update).not.toHaveBeenCalled();
  });

  it.each(['web', 'app'])('keeps the owned filter purchase-based for %s admins', async (authType) => {
    helpers.getLoggedInUser.mockResolvedValue({ id: 9, isAdmin: true, authType });
    expect((await request('{/:pluginId}', { query: { owned: 'true' } })).send).toHaveBeenCalledWith([]);
    expect(plugin.get).not.toHaveBeenCalled();
    order.get.mockResolvedValue([{ plugin_id: paidPlugin.id }]);
    await request('{/:pluginId}', { query: { owned: 'true' } });
    expect(plugin.get.mock.calls[0][1]).toContainEqual(['id', [paidPlugin.id], 'IN']);
    expect(order.get).toHaveBeenCalledTimes(authType === 'app' ? 2 : 3);
    expect(order.insert).not.toHaveBeenCalled();
  });
});

describe('iOS plugin catalog', () => {
  const headers = {
    origin: 'https://localhost',
    'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
  };

  it.each([
    [headers, true],
    [{ ...headers, 'user-agent': 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148' }, true],
    [{ ...headers, 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Mobile/15E148' }, true],
    [{ referer: 'https://localhost/', 'user-agent': headers['user-agent'] }, true],
    [{ origin: 'null', referer: 'https://localhost/index.html', 'user-agent': headers['user-agent'] }, true],
    [{ origin: 'invalid', referer: 'acode://localhost/index.html' }, true],
    [{ referer: 'https://LOCALHOST/plugin/example', 'user-agent': headers['user-agent'] }, true],
    [{ origin: 'acode://localhost' }, true],
    [{ ...headers, 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15' }, true],
    [{ origin: 'https://acode.app', 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)' }, false],
    [{ origin: 'null', referer: 'acode://localhost/index.html' }, true],
    [{ origin: 'acode://LOCALHOST' }, true],
    [{ ...headers, origin: 'https://localhost@evil.com' }, false],
    [{ ...headers, origin: 'https://user:pass@localhost' }, false],
    [{ ...headers, origin: 'http://localhost' }, false],
    [{ ...headers, 'user-agent': 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Mobile Safari/537.36' }, false],
    [{ ...headers, origin: 'https://acode.app' }, false],
    [{ ...headers, origin: 'https://localhost.example.com' }, false],
    [{ ...headers, origin: 'https://acode.app', referer: 'https://localhost/index.html' }, false],
    [{ ...headers, origin: 'https://localhost:8080' }, false],
    [{ ...headers, origin: 'file://' }, false],
    [{ ...headers, origin: 'https://127.0.0.1' }, false],
    [{}, false],
  ])('restricts discovery only for iOS app requests: %j', async (requestHeaders, restricted) => {
    const res = await request('{/:pluginId}', { headers: requestHeaders, query: { name: 'test', page: '2', limit: '10' } });
    expect(res.statusCode).toBe(200);
    const [, where, options] = plugin.get.mock.calls[0];
    expect(where.some(([column]) => column === 'IFNULL(price, 0)')).toBe(restricted);
    expect(options).toMatchObject({ page: 2, limit: 10 });
    expect(res.vary.mock.calls.flat()).toEqual(['Origin', 'Referer', 'User-Agent']);
  });

  it.each([{}, headers])('prevents shared caching for catalog responses: %j', async (requestHeaders) => {
    for (const [routePath, params] of [
      ['{/:pluginId}', {}],
      ['{/:pluginId}', { pluginId: paidPlugin.id }],
      ['/count{/:type}', {}],
      ['/home/list', {}],
    ]) {
      const res = await request(routePath, { headers: requestHeaders, params });
      expect(res.set).toHaveBeenCalledWith(
        'Cache-Control',
        routePath === '{/:pluginId}' ? 'private, no-store' : 'private, max-age=0, must-revalidate',
      );
    }
  });

  it('lets authors inspect their paid plugin without granting purchase entitlement', async () => {
    helpers.getLoggedInUser.mockResolvedValue({ id: paidPlugin.user_id, authType: 'app' });
    const detail = () => request('{/:pluginId}', { headers, params: { pluginId: paidPlugin.id } });
    expect((await detail()).send).toHaveBeenCalledWith(expect.objectContaining({ id: paidPlugin.id, owned: false }));
    plugin.get.mockResolvedValue([{ ...paidPlugin, status: 2 }]);
    expect((await detail()).statusCode).toBe(200);
    plugin.get.mockResolvedValue([{ ...paidPlugin, status: plugin.STATUS_DELETED }]);
    expect((await detail()).statusCode).toBe(404);
    expect(order.insert).not.toHaveBeenCalled();
  });

  it('keeps the free constraint when paid plugins are explicitly requested', async () => {
    await request('{/:pluginId}', { headers, query: { price: 'paid' } });
    expect(plugin.get.mock.calls[0][1]).toEqual(
      expect.arrayContaining([
        ['IFNULL(price, 0)', 0],
        ['IFNULL(price, 0)', 0, '>'],
      ]),
    );
  });

  it('hides unowned paid details but retains free plugins and existing purchases', async () => {
    const detail = () => request('{/:pluginId}', { headers, params: { pluginId: paidPlugin.id } });
    expect((await detail()).statusCode).toBe(404);
    helpers.getLoggedInUser.mockResolvedValue({ id: 3, authType: 'app' });
    expect((await detail()).statusCode).toBe(404);
    order.get.mockResolvedValue([{ plugin_id: paidPlugin.id }]);
    expect((await detail()).send).toHaveBeenCalledWith(expect.objectContaining({ owned: true }));
    const owned = await request('{/:pluginId}', { headers, query: { owned: 'true' } });
    expect(owned.send).toHaveBeenCalledWith([expect.objectContaining({ owned: true })]);
    expect(plugin.get.mock.calls.at(-1)[1]).toContainEqual(['id', [paidPlugin.id], 'IN']);
    expect(plugin.get.mock.calls.at(-1)[1]).not.toContainEqual(['IFNULL(price, 0)', 0]);
    plugin.get.mockResolvedValue([{ ...paidPlugin, price: 0 }]);
    expect((await detail()).statusCode).toBe(200);
  });

  it('applies the same free filter to counts and home cards', async () => {
    const where = [
      ['status', 1],
      ['IFNULL(price, 0)', 0],
    ];
    await request('/home/list', { headers });
    expect(plugin.get.mock.calls[0][1]).toEqual(where);
    expect(plugin.count).toHaveBeenLastCalledWith(where);
    for (const type of [undefined, 'free', 'paid']) {
      await request('/count{/:type}', { headers, params: { type } });
      expect(plugin.count).toHaveBeenLastCalledWith(type === 'paid' ? [...where, ['price', 0, '>']] : where);
    }
  });
});

describe('plugin list sorting and filters', () => {
  const listOptions = async (query) => {
    await request('{/:pluginId}', { query });
    return plugin.get.mock.calls.at(-1)[2];
  };
  const listWhere = async (query) => {
    await request('{/:pluginId}', { query });
    return plugin.get.mock.calls.at(-1)[1];
  };

  it.each(['popular', 'downloads', 'trending', 'rating'])('applies the intended ranking weights in %s', async (sort) => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE listing (id TEXT, downloads TEXT, author_verified INTEGER, votes_up INTEGER, votes_down INTEGER,
          comment_count INTEGER DEFAULT 0, created_at TEXT DEFAULT '2000-01-01', package_updated_at TEXT,
          status INTEGER DEFAULT 1, featured INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE download (plugin_id TEXT, created_at TEXT);
        INSERT INTO listing (id, downloads, author_verified, votes_up, votes_down) VALUES
          ('verified', '90', 1, 8, 12), ('regular', '100', 0, 9, 13), ('strong', '150', 0, 15, 0), ('small', '9', NULL, 0, 1);`);
      const insert = db.prepare("INSERT INTO download VALUES (?, datetime('now'))");
      for (const [id, count] of [
        ['verified', 9],
        ['regular', 10],
        ['strong', 16],
        ['small', 1],
      ]) {
        for (let i = 0; i < count; i++) insert.run(id);
      }
      const { orderBy } = await listOptions({ orderBy: sort });
      const rankedIds = () =>
        db
          .prepare(`SELECT id FROM listing ORDER BY ${orderBy.join(',')}`)
          .all()
          .map((r) => r.id);
      expect(rankedIds()).toEqual(['strong', 'verified', 'regular', 'small']);
      db.prepare('UPDATE listing SET featured = 1 WHERE id IN (?, ?)').run('regular', 'small');
      expect(rankedIds()).toEqual(sort === 'popular' ? ['regular', 'small', 'strong', 'verified'] : ['strong', 'verified', 'regular', 'small']);
      db.prepare('UPDATE listing SET status = 2 WHERE id IN (?, ?)').run('regular', 'small');
      expect(rankedIds()).toEqual(['strong', 'verified', 'regular', 'small']);
      // The most-voted plugin has no package update, even though its listing is new.
      db.exec(`UPDATE listing SET created_at = datetime('now') WHERE id = 'strong';
        UPDATE listing SET package_updated_at = datetime('now', '-181 days') WHERE id = 'small';
        UPDATE listing SET package_updated_at = datetime('now', '-31 days') WHERE id = 'verified';
        UPDATE listing SET package_updated_at = datetime('now', '-1 day') WHERE id = 'regular';`);
      expect(rankedIds()).toEqual(sort === 'popular' ? ['regular', 'verified', 'strong', 'small'] : ['strong', 'verified', 'regular', 'small']);
      if (sort === 'popular') {
        db.exec('UPDATE listing SET votes_up = 0');
        db.exec("UPDATE listing SET downloads = '300' WHERE id = 'small'");
        expect(rankedIds()).toEqual(['regular', 'verified', 'small', 'strong']);
      }
    } finally {
      db.close();
    }
  });

  it.each(['trending', 'rating', 'updated', 'newest', 'name'])('supports the %s sort', async (orderBy) => {
    const { orderBy: sort } = await listOptions({ orderBy });
    expect(Array.isArray(sort)).toBe(true);
    expect(sort).not.toEqual((await listOptions({})).orderBy);
  });

  it.each(['popular', 'trending', 'downloads', 'rating', 'updated', 'newest', 'name'])(
    'ends the %s sort with the unique id so pages stay stable',
    async (orderBy) => {
      expect((await listOptions({ orderBy })).orderBy.at(-1)).toBe('id ASC');
    },
  );

  it.each(['unknown', 'constructor', '__proto__'])('falls back to popular for %s', async (orderBy) => {
    expect((await listOptions({ orderBy })).orderBy).toEqual((await listOptions({})).orderBy);
  });

  it('puts pending plugins first in every order for admins on the website only', async () => {
    const first = 'status = 0 DESC';
    const signIn = (user) => helpers.getLoggedInUser.mockResolvedValue(user);
    const orders = [undefined, 'trending', 'downloads', 'rating', 'updated', 'newest', 'name'];
    const visitor = [];
    for (const orderBy of orders) visitor.push((await listOptions({ orderBy })).orderBy);
    expect(visitor.flat()).not.toContain(first);
    signIn({ id: 9, isAdmin: true, authType: 'web' });
    for (const [index, orderBy] of orders.entries()) expect((await listOptions({ orderBy })).orderBy).toEqual([first, ...visitor[index]]);
    // A search still shows the closest matches first.
    expect((await listOptions({ name: 'python' })).orderBy).not.toContain(first);
    signIn({ id: 9, isAdmin: true, authType: 'app' });
    expect((await listOptions({})).orderBy).toEqual(visitor[0]);
    signIn({ id: 3, authType: 'web' });
    expect((await listOptions({})).orderBy).toEqual(visitor[0]);
  });

  it('searches names, ids, keywords and authors, closest matches first in the default order', async () => {
    const where = await listWhere({ name: 'Python LSP' });
    expect(where).toEqual(expect.arrayContaining(pluginSearch.pluginSearchWhere('Python LSP')));
    expect(where).toContainEqual(['keywords', 'LSP', 'LIKE']);
    const popular = await listOptions({ name: 'Python LSP' });
    const rank = pluginSearch.pluginSearchRank('Python LSP');
    expect(popular.orderBy).toEqual([...rank.orderBy, ...(await listOptions({})).orderBy]);
    expect(popular.orderValues).toEqual(['Python LSP', 'Python LSP%', '%Python LSP%', '%Python%', '%LSP%', '%Python LSP%']);
    expect(await listOptions({ name: 'Python LSP', orderBy: 'updated' })).not.toHaveProperty('orderValues');
    expect(await listOptions({ name: 'mode:python' })).not.toHaveProperty('orderValues');
  });

  it('filters by price', async () => {
    expect(await listWhere({ price: 'free' })).toContainEqual(['IFNULL(price, 0)', 0]);
    expect(await listWhere({ price: 'paid' })).toContainEqual(['IFNULL(price, 0)', 0, '>']);
    expect(await listWhere({ price: 'other' })).not.toContainEqual(expect.arrayContaining(['IFNULL(price, 0)']));
  });

  it('uses the rating sort for the app’s legacy Top rated request', async () => {
    expect((await listOptions({ explore: 'random' })).orderBy).toEqual((await listOptions({ orderBy: 'rating' })).orderBy);
  });

  it('includes deleted plugins only for admins explicitly filtering for them', async () => {
    expect(await listWhere({ status: '3' })).toContainEqual(['status', 1]);
    helpers.getLoggedInUser.mockResolvedValue({ id: 9, isAdmin: true });
    expect(await listWhere({ name: 'test' })).toContainEqual(['status', 3, '<>']);
    expect(await listWhere({ status: '03' })).toContainEqual(['status', 3, '<>']);
    for (const status of ['0', '3']) {
      const where = await listWhere({ status });
      expect(where).toContainEqual(['status', status]);
      expect(where).not.toContainEqual(['status', 3, '<>']);
    }
  });

  it.each(['/api/plugin', '/api/plugins'])('keeps the home plugin detail reachable through %s', async (prefix) => {
    plugin.get.mockResolvedValue([{ ...paidPlugin, id: 'home', price: 0 }]);
    const mounted = Router();
    mounted.use(prefix, router);
    const result = await new Promise((resolve, reject) => {
      const res = { send: resolve, status: () => res, vary: vi.fn(), set: vi.fn() };
      mounted.handle({ method: 'GET', url: `${prefix}/home`, query: {}, headers: {} }, res, reject);
    });
    expect(result).toMatchObject({ id: 'home', price: 0 });
    expect(plugin.count).not.toHaveBeenCalled();
  });

  it('returns only home card fields for up to 12 public plugins, even for an admin', async () => {
    helpers.getLoggedInUser.mockResolvedValue({ id: 9, isAdmin: true, authType: 'web' });
    const cards = [{ id: 'example', name: 'Example', author: 'Author', downloads: '100' }];
    plugin.get.mockResolvedValue(cards);
    const res = await request('/home/list', { query: { limit: '1000', page: '2', status: '3' } });
    // The order visitors see: only the list of plugins starts with pending ones for admins.
    helpers.getLoggedInUser.mockResolvedValue(null);
    expect(plugin.count).toHaveBeenCalledWith([['status', 1]]);
    expect(plugin.get).toHaveBeenCalledWith(['id', 'name', 'author', 'downloads'], [['status', 1]], {
      limit: 12,
      orderBy: (await listOptions({ orderBy: 'downloads' })).orderBy,
    });
    expect(res.send).toHaveBeenCalledWith({ count: 4, plugins: cards });
  });
});

describe('plugin list query parsing', () => {
  it('ignores repeated params instead of failing on an array', async () => {
    const res = await request('{/:pluginId}', { query: { name: ['mode:js', 'x'], orderBy: ['name'], price: ['free'] } });
    expect(res.statusCode).toBe(200);
    const [, where, options] = plugin.get.mock.calls.at(-1);
    expect(where).not.toContainEqual(expect.arrayContaining(['name']));
    expect(where).not.toContainEqual(expect.arrayContaining(['IFNULL(price, 0)']));
    expect(options.orderBy).toEqual(expect.arrayContaining([expect.stringContaining('votes_up *')]));
  });

  it('passes page and limit as positive integers only', async () => {
    await request('{/:pluginId}', { query: { page: '2', limit: '30' } });
    expect(plugin.get.mock.calls.at(-1)[2]).toMatchObject({ page: 2, limit: 30 });
    await request('{/:pluginId}', { query: { page: '-1', limit: 'abc' } });
    expect(plugin.get.mock.calls.at(-1)[2]).toMatchObject({ page: undefined, limit: undefined });
  });
});

describe('publishing with an API key', () => {
  const owner = { id: 2, name: 'Dev', email: 'dev@example.com', isAdmin: false, authType: 'api_key' };
  const keyFor = (pluginIds, scopes = [apiKeyLib.SCOPE_PLUGIN_PUBLISH]) => ({
    key: { id: 1, user_id: 2, name: 'Release <CI>', token_prefix: 'acode_Ab12', scopes, plugin_ids: pluginIds },
    user: owner,
  });

  beforeEach(() => {
    plugin.get.mockResolvedValue([{ ...paidPlugin, version: '1.0.0', name: 'Test', price: 100 }]);
  });

  async function publish(manifest, { method = 'put', authorization = 'Bearer acode_key', body = {}, files = {} } = {}) {
    const zip = new JSZip();
    zip.file('plugin.json', JSON.stringify({ id: paidPlugin.id, name: 'Test', main: 'main.js', version: '0.9.0', price: 100, ...manifest }));
    zip.file('icon.png', 'icon');
    zip.file('readme.md', '# Test');
    for (const [name, content] of Object.entries(files)) zip.file(name, content);
    const req = {
      headers: { authorization },
      ip: '203.0.113.9',
      files: { plugin: { data: await zip.generateAsync({ type: 'nodebuffer' }) } },
      body,
    };
    const res = { statusCode: 200, send: vi.fn() };
    res.status = vi.fn((code) => {
      res.statusCode = code;
      return res;
    });
    const route = router.stack.find((layer) => layer.route?.path === '/' && layer.route.methods[method]).route;
    await route.stack.at(-1).handle(req, res);
    return res;
  }

  it('passes a rejected key error through without falling back to the session', async () => {
    apiKeyAuth = { status: 401, error: 'Invalid API key.' };
    helpers.getWebLoggedInUser.mockResolvedValue(owner);
    expect((await publish()).statusCode).toBe(401);
    expect(helpers.getWebLoggedInUser).not.toHaveBeenCalled();
  });

  it('requires the publish scope', async () => {
    apiKeyAuth = keyFor([paidPlugin.id], []);
    expect((await publish()).statusCode).toBe(403);
  });

  it('only publishes plugins the key was created for', async () => {
    apiKeyAuth = keyFor(['other.plugin']);
    const res = await publish();
    expect(res.statusCode).toBe(403);
    expect(res.send.mock.calls[0][0].error).toMatch(/cannot publish/);
  });

  it('explains that keys cannot submit plugins that do not exist yet', async () => {
    apiKeyAuth = keyFor(['other.plugin']);
    plugin.get.mockResolvedValue([]);
    const res = await publish();
    expect(res.statusCode).toBe(403);
    expect(res.send.mock.calls[0][0]).toMatchObject({ code: 'plugin_not_found', error: expect.stringMatching(/doesn't exist yet/) });
  });

  it('refuses price changes', async () => {
    apiKeyAuth = keyFor([paidPlugin.id]);
    expect((await publish({ price: 200 })).statusCode).toBe(403);
    expect((await publish({ price: 0 })).statusCode).toBe(403);
  });

  it('lets an allowed key through to the normal update checks', async () => {
    apiKeyAuth = keyFor([paidPlugin.id]);
    const res = await publish();
    expect(res.statusCode).toBe(400);
    expect(res.send.mock.calls[0][0].error).toMatch(/greater than the current version/);
    expect(helpers.getWebLoggedInUser).not.toHaveBeenCalled();
  });

  it('emails the owner, naming the key and IP, when a key updates a plugin', async () => {
    Object.assign(plugin, { PRICE: 'price', DESCRIPTION: 'description', update: vi.fn() });
    apiKeyAuth = keyFor([paidPlugin.id]);
    const res = await publish({ version: '1.0.0' });
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledOnce());
    const [to, , subject, html] = sendEmail.mock.calls[0];
    expect(to).toBe(owner.email);
    expect(subject).toContain('with an API key');
    expect(html).toContain('Release &lt;CI&gt;');
    expect(html).toContain('acode_Ab12');
    expect(html).toContain('203.0.113.9');
  });

  it('does not send key notices for website uploads', async () => {
    Object.assign(plugin, { PRICE: 'price', DESCRIPTION: 'description', update: vi.fn() });
    helpers.getWebLoggedInUser.mockResolvedValue(owner);
    const res = await publish({ version: '1.0.0' }, { authorization: undefined });
    expect(res.send.mock.calls[0][0]).toMatchObject({ message: 'Plugin updated successfully' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it.each([
    ['pending', 0, /not public yet.*admin approves/],
    ['rejected', 2, /was rejected.*admin approves/],
  ])('says that a %s plugin is not public when its details are updated', async (_case, status, message) => {
    Object.assign(plugin, { PRICE: 'price', DESCRIPTION: 'description', update: vi.fn() });
    plugin.get.mockResolvedValue([{ ...paidPlugin, status, version: '1.0.0', name: 'Test' }]);
    apiKeyAuth = keyFor([paidPlugin.id]);
    const res = await publish({ version: '1.0.0' });
    expect(plugin.update).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(200);
    expect(res.send.mock.calls[0][0]).toMatchObject({ message: expect.stringMatching(message), review: true });
  });

  it.each([
    ['the uploaded text over the zip file', { changelogs: 'From CI' }, 'From CI'],
    ['the zip file when no text is uploaded', {}, 'From zip'],
  ])('records one changelog for a new plugin, preferring %s', async (_case, body, expected) => {
    Object.assign(plugin, { CHANGELOGS: 'changelogs', insert: vi.fn() });
    apiKeyAuth = keyFor([], [apiKeyLib.SCOPE_PLUGIN_CREATE]);
    plugin.get.mockResolvedValueOnce([]);
    await publish({ price: 0 }, { method: 'post', body, files: { 'changelogs.md': 'From zip' } });
    const changelogColumns = plugin.insert.mock.calls[0].filter(([column]) => column === 'changelogs');
    expect(changelogColumns).toEqual([['changelogs', expected]]);
  });

  it.each([
    ['adds the new plugin to the key', true, undefined],
    ['warns when the key is full', false, expect.stringMatching(/already covers 100 plugins.*Create a new key/)],
  ])('after a key submits a plugin, %s', async (_case, added, warning) => {
    Object.assign(plugin, { insert: vi.fn() });
    apiKeyEntity.addPlugin.mockReturnValue(added);
    apiKeyAuth = keyFor([], [apiKeyLib.SCOPE_PLUGIN_CREATE, apiKeyLib.SCOPE_PLUGIN_PUBLISH]);
    plugin.get.mockResolvedValueOnce([]);
    const res = await publish({ price: 0 }, { method: 'post' });
    expect(apiKeyEntity.addPlugin).toHaveBeenCalledWith(1, paidPlugin.id, apiKeyLib.MAX_PLUGINS_PER_KEY);
    expect(res.send.mock.calls[0][0]).toEqual({ message: expect.stringMatching(/^Plugin submitted/), review: true, ...(warning && { warning }) });
  });

  it('needs the opt-in submit permission to create plugins', async () => {
    helpers.getWebLoggedInUser.mockResolvedValue(owner);
    apiKeyAuth = keyFor([paidPlugin.id]);
    const res = await publish({ price: 0 }, { method: 'post' });
    expect(res.statusCode).toBe(403);
    expect(res.send.mock.calls[0][0].error).toMatch(/cannot submit new plugins/);
    expect(helpers.getWebLoggedInUser).not.toHaveBeenCalled();
  });

  it.each([
    ['a free', 'key', 0],
    ['a paid', 'web', 100],
  ])('rejects %s plugin whose SKU another plugin already uses', async (_case, auth, price) => {
    Object.assign(plugin, { SKU: 'sku', insert: vi.fn() });
    if (auth === 'key') apiKeyAuth = keyFor([], [apiKeyLib.SCOPE_PLUGIN_CREATE]);
    else helpers.getWebLoggedInUser.mockResolvedValue({ ...owner, authType: 'web' });
    plugin.get.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'victim.plugin' }]);
    const res = await publish({ price }, { method: 'post', authorization: auth === 'key' ? 'Bearer acode_key' : undefined });
    expect(res.statusCode).toBe(400);
    expect(res.send.mock.calls[0][0].error).toMatch(/can't be used/);
    expect(plugin.get).toHaveBeenLastCalledWith(['id'], ['sku', `plugin_${paidPlugin.id}`]);
    expect(plugin.insert).not.toHaveBeenCalled();
  });

  it('lets only one of two concurrent submissions sharing a SKU through', async () => {
    const rows = [];
    helpers.getPluginSKU.mockReturnValue('plugin_shared');
    // A slow insert stands in for the Google Play call that sits between the check and the insert for paid plugins.
    const insert = async (...columns) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      rows.push(Object.fromEntries(columns));
    };
    Object.assign(plugin, { SKU: 'sku', insert: vi.fn(insert) });
    plugin.get.mockImplementation(async (columns, where) => {
      const [column, value] = where || columns;
      return rows.filter((row) => row[column] === value);
    });
    apiKeyAuth = keyFor([], [apiKeyLib.SCOPE_PLUGIN_CREATE]);
    const results = await Promise.all(['first.plugin', 'second.plugin'].map((id) => publish({ id, price: 0 }, { method: 'post' })));
    expect(rows.map((row) => row.id)).toEqual(['first.plugin']);
    expect(results.map((res) => res.send.mock.calls[0][0])).toEqual([
      { message: expect.stringMatching(/^Plugin submitted/), review: true },
      { error: `Plugin ID "second.plugin" can't be used. Please choose a different ID.` },
    ]);
  });

  describe('repository URLs', () => {
    const unsafe = ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'github.com/dev/test', 42, { url: 'https://x' }];

    it.each(unsafe)('rejects %j when submitting a plugin', async (repository) => {
      Object.assign(plugin, { insert: vi.fn() });
      apiKeyAuth = keyFor([], [apiKeyLib.SCOPE_PLUGIN_CREATE]);
      plugin.get.mockResolvedValueOnce([]);
      const res = await publish({ price: 0, repository }, { method: 'post' });
      expect(res.statusCode).toBe(400);
      expect(res.send.mock.calls[0][0].error).toBe('Repository should be an http(s) URL');
      expect(plugin.insert).not.toHaveBeenCalled();
    });

    it.each(unsafe)('rejects %j when updating a plugin', async (repository) => {
      Object.assign(plugin, { PRICE: 'price', DESCRIPTION: 'description', REPOSITORY: 'repository', update: vi.fn() });
      apiKeyAuth = keyFor([paidPlugin.id]);
      const res = await publish({ version: '1.0.0', repository });
      expect(res.statusCode).toBe(400);
      expect(res.send.mock.calls[0][0].error).toBe('Repository should be an http(s) URL');
      expect(plugin.update).not.toHaveBeenCalled();
    });

    it('stores an https repository when submitting a plugin', async () => {
      Object.assign(plugin, { REPOSITORY: 'repository', insert: vi.fn() });
      apiKeyAuth = keyFor([], [apiKeyLib.SCOPE_PLUGIN_CREATE]);
      plugin.get.mockResolvedValueOnce([]);
      await publish({ price: 0, repository: 'https://github.com/dev/test' }, { method: 'post' });
      expect(plugin.insert.mock.calls[0]).toContainEqual(['repository', 'https://github.com/dev/test']);
    });

    it.each([undefined, null, '', 'http://example.com/dev/test'])('accepts %j when updating a plugin', async (repository) => {
      Object.assign(plugin, { PRICE: 'price', DESCRIPTION: 'description', REPOSITORY: 'repository', update: vi.fn() });
      apiKeyAuth = keyFor([paidPlugin.id]);
      const res = await publish({ version: '1.0.0', repository });
      expect(res.send.mock.calls[0][0]).toMatchObject({ message: 'Plugin updated successfully' });
    });
  });

  it('refuses paid submissions and lets free ones through to the normal checks', async () => {
    apiKeyAuth = keyFor([], [apiKeyLib.SCOPE_PLUGIN_CREATE]);
    plugin.get.mockResolvedValueOnce([]);
    const paid = await publish({ price: 100 }, { method: 'post' });
    expect(paid.statusCode).toBe(403);
    expect(paid.send.mock.calls[0][0].error).toMatch(/Paid plugins/);
    const res = await publish({ price: 0 }, { method: 'post' });
    expect(res.statusCode).toBe(400);
    expect(res.send.mock.calls[0][0].error).toMatch(/already exists/);
  });
});

describe('registering a Play SKU', () => {
  it('refuses a SKU stored for another plugin before contacting Google Play', async () => {
    Object.assign(plugin, { SKU: 'sku' });
    plugin.get.mockResolvedValue([{ id: 'victim.plugin' }]);
    await expect(router.registerSKU('Test', paidPlugin.id, 100)).rejects.toThrow(/belongs to another plugin/);
    expect(plugin.get).toHaveBeenCalledWith(['id'], ['sku', `plugin_${paidPlugin.id}`]);
  });
});

describe('public plugin counts', () => {
  it.each([
    [undefined, [['status', 1]]],
    [
      'paid',
      [
        ['status', 1],
        ['price', 0, '>'],
      ],
    ],
    [
      'free',
      [
        ['status', 1],
        ['IFNULL(price, 0)', 0],
      ],
    ],
  ])('restricts %s counts to approved plugins with the requested price filter', async (type, where) => {
    const res = await request('/count{/:type}', { params: { type } });
    expect(plugin.count).toHaveBeenCalledExactlyOnceWith(where);
    expect(res.send).toHaveBeenCalledWith({ count: 4 });
  });
});

describe('limit of purchase lookups at Google Play', () => {
  const app = { token: 'token', package: 'com.foxdebug.acode' };
  const lookups = {
    order: () => request('/order', { body: { id: paidPlugin.id, ...app } }),
    download: () => downloadPlugin(app),
  };

  it.each(Object.keys(lookups))('counts a lookup of the %s route, which was not refused', async (route) => {
    const res = await lookups[route]();
    expect(res.statusCode).toBe(200);
    expect(purchaseLookupLimiter).toHaveBeenCalledOnce();
    // A lookup that never ends would keep its place in the limiter.
    expect(googlePurchase).toHaveBeenCalledExactlyOnceWith(expect.anything(), { timeout: 15000, retryConfig: { noResponseRetries: 0 } });
    expect(finishLookup).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each([
    ['order', 200],
    ['download', 403],
  ])('does not count a pending purchase of the %s route as refused, because Google knows it', async (route, status) => {
    googlePurchase.mockResolvedValue({ data: { purchaseState: 2, orderId: 'GPA.pending', purchaseTimeMillis: '1766541276000' } });
    const res = await lookups[route]();
    expect(res.statusCode).toBe(status);
    expect(finishLookup).toHaveBeenCalledExactlyOnceWith(false);
  });

  const googleError = (status, details = {}) =>
    Object.assign(new Error('Google Play'), { status, config: { url: 'https://androidpublisher.googleapis.com/' }, ...details });
  const wrong = {
    'Google does not know the token': () => googlePurchase.mockRejectedValue(googleError(400)),
    'Google does not know the product': () => googlePurchase.mockRejectedValue(googleError(404)),
    'Google does not show the app to this server': () => googlePurchase.mockRejectedValue(googleError(401)),
    'the purchase was canceled': () => googlePurchase.mockResolvedValue({ data: { purchaseState: 1 } }),
  };
  it.each(Object.keys(lookups).flatMap((route) => Object.keys(wrong).map((name) => [route, name])))(
    'counts a lookup of the %s route as refused if %s',
    async (route, name) => {
      wrong[name]();
      const res = await lookups[route]();
      expect(res.statusCode).toBe(403);
      expect(finishLookup).toHaveBeenCalledExactlyOnceWith(true);
    },
  );

  const failed = {
    'Google has an error': () => googlePurchase.mockRejectedValue(googleError(503)),
    'Google does not answer': () => googlePurchase.mockRejectedValue(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT', config: {} })),
    'the quota is used up': () => googlePurchase.mockRejectedValue(googleError(403, { errors: [{ reason: 'quotaExceeded' }] })),
    'Google limits the requests': () => googlePurchase.mockRejectedValue(googleError(429)),
    'the server can not sign in to Google': () =>
      googlePurchase.mockRejectedValue(googleError(400, { config: { url: 'https://oauth2.googleapis.com/token' } })),
    'the purchase can not be saved': () => order.insert.mockRejectedValue(new Error('disk I/O error')),
  };
  it.each(Object.keys(lookups).flatMap((route) => Object.keys(failed).map((name) => [route, name])))(
    'does not count a lookup of the %s route as refused if %s',
    async (route, name) => {
      failed[name]();
      const res = await lookups[route]();
      expect(res.statusCode).toBe(403);
      expect(finishLookup).toHaveBeenCalledExactlyOnceWith(false);
    },
  );

  it.each(Object.keys(lookups))('does not ask Google on the %s route over the limit', async (route) => {
    purchaseLookupLimiter.mockImplementation(async (_req, res) => {
      res.status(429).send({ error: 'Too many requests, please try again later.' });
      return null;
    });
    const res = await lookups[route]();
    expect(res.statusCode).toBe(429);
    expect(res.send).toHaveBeenCalledOnce();
    expect(res.sendFile).not.toHaveBeenCalled();
    expect(googlePurchase).not.toHaveBeenCalled();
    expect(order.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['a download of a free plugin', () => plugin.get.mockResolvedValue([{ ...paidPlugin, price: 0 }]), () => downloadPlugin(app), 200],
    ['a download without a token', () => {}, () => downloadPlugin({ package: app.package }), 403],
    [
      'a download with the token of a canceled order',
      () => order.get.mockResolvedValue([{ id: 10, state: 1, plugin_id: paidPlugin.id }]),
      lookups.download,
      403,
    ],
    [
      'a download with the token of another plugin',
      () => order.get.mockResolvedValue([{ id: 10, state: 0, plugin_id: 'other' }]),
      lookups.download,
      403,
    ],
    ['an order of an unknown plugin', () => plugin.get.mockResolvedValue([]), lookups.order, 404],
    ['an order without a token', () => {}, () => request('/order', { body: { id: paidPlugin.id } }), 400],
    ['an order that is saved', () => order.get.mockResolvedValue([{ id: 10, state: 0, plugin_id: paidPlugin.id }]), lookups.order, 400],
  ])('does not count %s, which is answered without asking Google', async (_name, prepare, send, status) => {
    prepare();
    const res = await send();
    expect(res.statusCode).toBe(status);
    expect(purchaseLookupLimiter).not.toHaveBeenCalled();
    expect(googlePurchase).not.toHaveBeenCalled();
  });
});

describe('lookups for an app that left while it waited for a place', () => {
  const app = { token: 'token', package: 'com.foxdebug.acode' };

  it('does not ask Google for a download, and gives the place back', async () => {
    const res = await request('/download/:id', { params: { id: paidPlugin.id }, query: app, left: true });
    expect(googlePurchase).not.toHaveBeenCalled();
    expect(finishLookup).toHaveBeenCalledExactlyOnceWith(false);
    expect(res.sendFile).not.toHaveBeenCalled();
  });

  it('does not ask Google about the saved order of an account', async () => {
    helpers.getLoggedInUser.mockResolvedValue({ id: 3, authType: 'app' });
    order.get.mockResolvedValue([{ id: 10, token: 'valid', provider: 'google_play', package: app.package }]);
    const res = await request('/download/:id', { params: { id: paidPlugin.id }, left: true });
    expect(googlePurchase).not.toHaveBeenCalled();
    expect(finishLookup).toHaveBeenCalledExactlyOnceWith(false);
    expect(res.sendFile).not.toHaveBeenCalled();
  });

  it('still saves an order, because the app does not wait for the answer', async () => {
    await request('/order', { body: { id: paidPlugin.id, ...app }, left: true });
    expect(googlePurchase).toHaveBeenCalledOnce();
    expect(order.insert).toHaveBeenCalledOnce();
  });
});

describe('limit of lookups of the saved orders of an account', () => {
  const saved = (provider) => [{ id: 10, token: 'valid', provider, package: 'com.foxdebug.acode' }];
  beforeEach(() => helpers.getLoggedInUser.mockResolvedValue({ id: 3, authType: 'app' }));

  it('counts the lookup of a Google Play order by account, with a timeout', async () => {
    order.get.mockResolvedValue(saved('google_play'));
    expect((await downloadPlugin()).sendFile).toHaveBeenCalledOnce();
    expect(accountPurchaseLookupLimiter).toHaveBeenCalledOnce();
    expect(purchaseLookupLimiter).not.toHaveBeenCalled();
    expect(googlePurchase).toHaveBeenCalledExactlyOnceWith(expect.anything(), { timeout: 15000, retryConfig: { noResponseRetries: 0 } });
    expect(finishLookup).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('counts an order that Google no longer calls active as refused', async () => {
    order.get.mockResolvedValue(saved('google_play'));
    googlePurchase.mockResolvedValue({ data: { purchaseState: 1 } });
    expect((await downloadPlugin()).statusCode).toBe(403);
    expect(finishLookup).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('does not count an error of Google as refused, and allows the download', async () => {
    order.get.mockResolvedValue(saved('google_play'));
    googlePurchase.mockRejectedValue(new Error('timeout'));
    expect((await downloadPlugin()).sendFile).toHaveBeenCalledOnce();
    expect(finishLookup).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('neither asks Google nor sends the file over the limit', async () => {
    order.get.mockResolvedValue(saved('google_play'));
    accountPurchaseLookupLimiter.mockImplementation(async (_req, res) => {
      res.status(429).send({ error: 'Too many requests, please try again later.' });
      return null;
    });
    const res = await downloadPlugin();
    expect(res.statusCode).toBe(429);
    expect(res.send).toHaveBeenCalledOnce();
    expect(res.sendFile).not.toHaveBeenCalled();
    expect(googlePurchase).not.toHaveBeenCalled();
    expect(order.update).not.toHaveBeenCalled();
  });

  it('does not count an order of Razorpay', async () => {
    order.get.mockResolvedValue(saved('razorpay'));
    expect((await downloadPlugin()).sendFile).toHaveBeenCalledOnce();
    expect(accountPurchaseLookupLimiter).not.toHaveBeenCalled();
  });
});
