import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import loadWithDb from './fixtures/loadWithDb.cjs';

const { AppStoreServerAPIClient, SignedDataVerifier } = require('@apple/app-store-server-library');
const { google } = require('googleapis');

const APPLE = 'MK5L2XWXYZ';
const GPA = 'GPA.1234-5678-9012-34567';
const PAID = Date.UTC(2026, 0, 2);

let dir;
let db;
let findProOrder;
let getOrder;
let log;

beforeEach(() => {
  for (const name of ['PRIVATE_KEY', 'KEY_ID', 'ISSUER_ID']) vi.stubEnv(`APPLE_STORE_${name}`, 'test');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acode-pro-order-'));
  getOrder = vi.fn();
  vi.spyOn(google, 'androidpublisher').mockReturnValue({ orders: { get: getOrder } });
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const loaded = loadWithDb(path.join(dir, 'test.sqlite3'));
  db = loaded.db;
  ({ findProOrder } = loaded.load('lib/proStoreOrder.js'));
});

afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('App Store', () => {
  const transaction = { productId: 'acode_pro_new', transactionId: '43', originalTransactionId: '42', purchaseDate: PAID };
  function answer(transactions, status = 0) {
    vi.spyOn(SignedDataVerifier.prototype, 'verifyAndDecodeTransaction').mockImplementation(async (token) => transactions[token]);
    return vi
      .spyOn(AppStoreServerAPIClient.prototype, 'lookUpOrderId')
      .mockResolvedValue({ status, ...(!status && { signedTransactions: Object.keys(transactions) }) });
  }

  it('finds Pro in an order, by the first transaction of the purchase', async () => {
    const lookUp = answer({ plugin: { ...transaction, productId: 'plugin_1' }, pro: transaction });
    expect(await findProOrder('app_store', APPLE)).toEqual({ purchaseId: '42', purchasedAt: '2026-01-02T00:00:00.000Z' });
    expect(lookUp).toHaveBeenCalledWith(APPLE);
  });

  it.each([
    ['unknown', {}, 1, 'no such order'],
    ['of something else', { plugin: { ...transaction, productId: 'plugin_1' } }, 0, 'not for Acode Pro'],
    ['refunded', { pro: { ...transaction, revocationDate: PAID + 1 } }, 0, 'refunded'],
  ])('refuses an order that is %s', async (_name, transactions, status, message) => {
    answer(transactions, status);
    await expect(findProOrder('app_store', APPLE)).rejects.toMatchObject({ status: 400, message: expect.stringContaining(message) });
  });

  it('accepts nothing that Apple has not signed', async () => {
    vi.spyOn(AppStoreServerAPIClient.prototype, 'lookUpOrderId').mockResolvedValue({ status: 0, signedTransactions: ['forged'] });
    await expect(findProOrder('app_store', APPLE)).rejects.toMatchObject({ status: 503 });
  });

  it('accepts nothing without the keys to ask Apple', async () => {
    vi.stubEnv('APPLE_STORE_KEY_ID', '');
    await expect(findProOrder('app_store', APPLE)).rejects.toMatchObject({ status: 503 });
    expect(log.mock.lastCall[0]).toContain('APPLE_STORE_CONFIG_MISSING');
  });
});

describe('Google Play', () => {
  const missing = Object.assign(new Error(`${GPA} not found`), { status: 404 });
  const order = { orderId: GPA, state: 'PROCESSED', createTime: '2026-01-02T00:00:00.123456789Z', lineItems: [{ productId: 'acode_pro_new' }] };

  it('finds Pro bought in the app', async () => {
    getOrder.mockResolvedValue({ data: order });
    expect(await findProOrder('google_play', GPA)).toEqual({
      purchaseId: GPA,
      purchasedAt: '2026-01-02T00:00:00.123Z',
      packageName: 'com.foxdebug.acodefree',
    });
    expect(getOrder).toHaveBeenCalledExactlyOnceWith({ packageName: 'com.foxdebug.acodefree', orderId: GPA }, expect.anything());
  });

  it('finds Pro bought before v1.7.0', async () => {
    getOrder.mockResolvedValue({ data: { ...order, lineItems: [{ productId: 'acode_pro' }] } });
    expect((await findProOrder('google_play', GPA)).purchaseId).toBe(GPA);
  });

  it('counts the paid app as Pro, but not a plugin bought in it', async () => {
    const paidApp = { ...order, lineItems: [{ productId: 'com.foxdebug.acode', paidAppDetails: {} }] };
    getOrder.mockRejectedValueOnce(missing).mockResolvedValueOnce({ data: paidApp });
    expect((await findProOrder('google_play', GPA)).purchaseId).toBe(GPA);
    expect(getOrder.mock.lastCall[0].packageName).toBe('com.foxdebug.acode');

    getOrder.mockRejectedValueOnce(missing).mockResolvedValueOnce({ data: { ...order, lineItems: [{ productId: 'plugin_1' }] } });
    await expect(findProOrder('google_play', GPA)).rejects.toMatchObject({ status: 400, message: expect.stringContaining('not for Acode Pro') });
  });

  it.each([
    ['PENDING', 409, 'still processing'],
    ['CANCELED', 400, 'refunded'],
    ['PENDING_REFUND', 400, 'refunded'],
    ['REFUNDED', 400, 'refunded'],
    ['SOMETHING_NEW', 503, 'try again later'],
  ])('refuses an order in the state %s', async (state, status, message) => {
    getOrder.mockResolvedValue({ data: { ...order, state } });
    await expect(findProOrder('google_play', GPA)).rejects.toMatchObject({ status, message: expect.stringContaining(message) });
  });

  it('tells an unknown order from a lookup that failed, and logs no order id', async () => {
    getOrder.mockRejectedValue(missing);
    await expect(findProOrder('google_play', GPA)).rejects.toMatchObject({ status: 400, message: expect.stringContaining('no such order') });
    getOrder.mockRejectedValue(Object.assign(new Error(`No permission for ${GPA}`), { status: 403 }));
    await expect(findProOrder('google_play', GPA)).rejects.toMatchObject({ status: 503 });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.lastCall.join(' ')).toContain('403');
    expect(log.mock.lastCall.join(' ')).not.toContain('GPA');
  });
});
