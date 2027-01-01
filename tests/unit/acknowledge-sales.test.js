import loadWithDb from './fixtures/loadWithDb.cjs';

const { google } = require('googleapis');

const NOW = Date.UTC(2027, 0, 2, 1);
const HOUR = 3_600_000;
const APP = 'com.foxdebug.acodefree';

let reports;
let states;
let getOrder;
let acknowledge;
let listRefunds;
let androidpublisher;
let sendEmail;
let updateOrders;
let loaded;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  reports = {};
  states = {};
  getOrder = vi.fn(async ({ orderId }) => ({ data: { purchaseToken: `token-${orderId}` } }));
  acknowledge = vi.fn(async () => ({}));
  const get = async ({ token }) => ({ data: { purchaseState: 0, acknowledgementState: 0, ...states[token] } });
  listRefunds = vi.fn(async () => ({ data: {} }));
  androidpublisher = { orders: { get: getOrder }, purchases: { products: { get, acknowledge }, voidedpurchases: { list: listRefunds } } };
  vi.spyOn(google, 'androidpublisher').mockReturnValue(androidpublisher);
  sendEmail = vi.fn();
  updateOrders = vi.fn(async () => {});
  loaded = loadWithDb(':memory:', {
    'lib/downloadGr.js': async (year, month, type) => reports[`${type} ${year}-${month}`] ?? [],
    'lib/gapis.js': async () => {},
    'lib/sendEmail.js': sendEmail,
    'lib/updateOrders.js': updateOrders,
  });
});

afterEach(() => {
  loaded.db.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function sale(orderId, hoursAgo, change) {
  return {
    'Order Number': orderId,
    'Order Charged Timestamp': String((NOW - hoursAgo * HOUR) / 1000),
    'Financial Status': 'Charged',
    'Product Type': 'One-time product',
    'Package ID': APP,
    'SKU ID': 'acode_pro_new',
    ...change,
  };
}
const run = () => loaded.load('lib/acknowledgeSales.js')(androidpublisher);
const acknowledged = () => acknowledge.mock.calls.map(([{ token }]) => token);

it('acknowledges the products that were sold in the last days, also in the month before', async () => {
  reports['sales 2026-12'] = [sale('old', 100), sale('december', 70)];
  reports['sales 2027-1'] = [
    sale('app', 5, { 'Product Type': 'Paid app', 'SKU ID': '' }),
    sale('subscription', 5, { 'Product Type': 'Subscription' }),
    sale('refund', 5, { 'Financial Status': 'Refund' }),
    sale('plugin', 5, { 'SKU ID': 'plugin_1' }),
    sale('done', 5),
  ];
  states['token-done'] = { acknowledgementState: 1 };
  await run();
  expect(getOrder.mock.calls.map(([{ orderId }]) => orderId)).toEqual(['december', 'plugin', 'done']);
  expect(acknowledged()).toEqual(['token-december', 'token-plugin']);
  expect(acknowledge.mock.calls[1][0]).toMatchObject({ packageName: APP, productId: 'plugin_1' });
});

it('goes on after a sale that fails, and reports it without the order', async () => {
  reports['sales 2027-1'] = [sale('GPA.bad', 5), sale('good', 5)];
  getOrder.mockRejectedValueOnce(Object.assign(new Error('https://example.com/orders/GPA.bad failed'), { config: {}, code: 404 }));
  await expect(run()).rejects.toThrow('1 sales can’t be acknowledged at Google Play.');
  expect(acknowledged()).toEqual(['token-good']);
  expect(console.error.mock.calls).toEqual([
    [expect.stringMatching(/Sale not acknowledged on Google Play {2}error="Google Play: 404" product=acode_pro_new$/)],
  ]);
});

it.each([
  ['is missing', []],
  ['has other columns', [{ ...sale('new', 1), 'Order Charged Timestamp': undefined }]],
])('fails if the report %s', async (_name, rows) => {
  reports['sales 2027-1'] = rows;
  await expect(run()).rejects.toThrow('The sales report of Google Play has no recent sales.');
});

it('reports that the month before is missing, after the sales of the new one', async () => {
  reports['sales 2026-12'] = Object.assign([], { missing: true });
  reports['sales 2027-1'] = [sale('new', 5)];
  await expect(run()).rejects.toThrow('The sales report of Google Play of 2026-12 is missing.');
  expect(acknowledged()).toEqual(['token-new']);
});

it('accepts that a new month has no report yet', async () => {
  vi.setSystemTime(Date.UTC(2027, 0, 1, 1));
  reports['sales 2026-12'] = [sale('december', 30)];
  reports['sales 2027-1'] = Object.assign([], { missing: true });
  await run();
  expect(acknowledged()).toEqual(['token-december']);
});

it('still acknowledges the sales in a report that is too old, and reports both problems', async () => {
  reports['sales 2027-1'] = [sale('bad', 50), sale('good', 50)];
  getOrder.mockRejectedValueOnce(new Error('down'));
  await expect(run()).rejects.toThrow('1 sales can’t be acknowledged at Google Play. The sales report of Google Play has no recent sales.');
  expect(acknowledged()).toEqual(['token-good']);
});

describe('the daily job', () => {
  /** The job, and the error that it ended with: it fails after its email, so that its run is saved as failed. */
  let failure;
  const daily = async () => {
    failure = undefined;
    await loaded
      .load('crons/updateOrders.js')()
      .catch((error) => {
        failure = error;
      });
  };
  const subjects = () => sendEmail.mock.calls.map(([, , subject, text]) => [subject, text]);

  it('acknowledges sales although the order sync failed, and reports both', async () => {
    reports['sales 2027-1'] = [sale('good', 5), sale('bad', 5)];
    updateOrders.mockRejectedValue(new Error('Sync failed.'));
    getOrder.mockImplementation(async ({ orderId }) => {
      if (orderId === 'bad') throw new Error('down');
      return { data: { purchaseToken: 'token-good' } };
    });
    await daily();
    expect(acknowledged()).toEqual(['token-good']);
    expect(subjects()).toEqual([['Daily cron job failed', 'Cron job failed, Sync failed. 1 sales can’t be acknowledged at Google Play.']]);
  });

  it('syncs the orders although the report is missing', async () => {
    await daily();
    expect(updateOrders).toHaveBeenCalledOnce();
    expect(subjects()[0][0]).toBe('Daily cron job failed');
  });

  it('looks at the refunds of both apps, and reports it if that failed', async () => {
    reports['sales 2027-1'] = [sale('good', 5)];
    listRefunds.mockRejectedValueOnce(new Error('No refunds.'));
    await daily();
    expect(subjects()).toEqual([['Daily cron job failed', 'Cron job failed, The refunds of com.foxdebug.acode can’t be listed.']]);
    expect(failure.message).toBe('The refunds of com.foxdebug.acode can’t be listed.');
    // The other app is still asked.
    expect(listRefunds.mock.calls.map(([{ packageName }]) => packageName)).toEqual(['com.foxdebug.acode', 'com.foxdebug.acodefree']);
  });

  it('reports success if all worked', async () => {
    reports['sales 2027-1'] = [sale('good', 5)];
    await daily();
    expect(subjects()[0][0]).toBe('Daily cron job completed');
    expect(failure).toBeUndefined();
  });

  it.each([
    ['completed', 1],
    ['failed', 100],
  ])('only logs a refused email that it %s', async (result, hoursAgo) => {
    reports['sales 2027-1'] = [sale('good', hoursAgo)];
    sendEmail.mockRejectedValue(new Error('Refused'));
    await daily();
    const refused = `Email not sent  subject="Daily cron job ${result}" error="unknown error"`;
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.stringContaining(refused)));
    expect(sendEmail).toHaveBeenCalledOnce();
  });
});
