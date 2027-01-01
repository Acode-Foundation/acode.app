import { APIException, VerificationException, VerificationStatus } from '@apple/app-store-server-library';
import Database from 'better-sqlite3';
import { readEarnings, readSales, syncStoreSales } from '../../server/lib/storeSales';
import migration from '../../server/migrations/025_add_store_sales';

vi.mock('../../server/lib/log', () => ({ default: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

const NOW = Date.parse('2026-12-31T12:00:00Z');
const FREE_APP = 'com.foxdebug.acodefree';
const earning = (type, amount, extra = {}) => ({
  'Transaction Type': type,
  'Transaction Date': 'Nov 5, 2026',
  'Transaction Time': '10:00:00 AM PST',
  'Merchant Currency': 'INR',
  'Amount (Merchant Currency)': String(amount),
  'Package ID': FREE_APP,
  'Sku Id': 'acode_pro_new',
  ...extra,
});
const sale = (time, price, extra = {}) => ({
  'Package ID': FREE_APP,
  'SKU ID': 'plugin_1',
  'Order Charged Timestamp': String(Date.parse(time) / 1000),
  'Financial Status': 'Charged',
  'Item Price': String(price),
  'Currency of Sale': 'INR',
  ...extra,
});
const missing = Object.assign([], { missing: true });

let db;
beforeEach(() => {
  db = new Database(':memory:');
  migration.up(db);
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

describe('reports of Google Play', () => {
  it('adds up charges, fees and refunds per day and product, and shares withheld tax by revenue', () => {
    const rows = readEarnings([
      earning('Charge', '1,000'),
      earning('Google fee', -150),
      earning('Charge', 500, { 'Sku Id': 'plugin_9' }),
      earning('Charge refund', -500, { 'Sku Id': 'plugin_9' }),
      earning('Google fee refund', 0, { 'Sku Id': 'plugin_9' }),
      // Another app of the account, which has its share of the tax.
      earning('Charge', 1000, { 'Package ID': 'com.other' }),
      earning('Withholding tax', -20, { 'Package ID': '', 'Sku Id': '' }),
    ]);
    expect(rows).toEqual([
      { day: '2026-11-05', product: 'pro', orders: 1, refunds: 0, revenue: 1000, fee: 160 },
      { day: '2026-11-05', product: 'plugin', orders: 1, refunds: 1, revenue: 0, fee: 0 },
    ]);
  });

  it('refuses a report that changed instead of counting nothing', () => {
    expect(() => readEarnings([earning('Charge', '')])).toThrow('no usable amount');
    expect(() => readEarnings([earning('Charge', 5, { 'Merchant Currency': 'USD' })])).toThrow('not in INR');
    expect(() => readEarnings([earning('Charge', 5, { 'Transaction Date': '' })])).toThrow('no usable date');
    expect(() => readSales([sale('2026-12-05T00:00:00Z', 5, { 'Currency of Sale': 'XXX' })], '2026-12', {})).toThrow('No exchange rate for XXX');
  });

  it('reads only the sales of the Pacific month and converts their price', () => {
    const report = [
      sale('2026-12-01T07:59:00Z', 100),
      sale('2026-12-01T08:00:00Z', 100),
      sale('2027-01-01T07:59:00Z', 2, { 'Currency of Sale': 'USD' }),
      sale('2026-12-10T00:00:00Z', 100, { 'Financial Status': 'Refund' }),
    ];
    const rows = readSales(report, '2026-12', { USD: 0.01 });
    expect(rows.map(({ day, orders, refunds, revenue }) => [day, orders, refunds, revenue])).toEqual([
      ['2026-12-01', 1, 0, 100],
      ['2027-01-01', 1, 0, 200],
      ['2026-12-10', 0, 1, -100],
    ]);
    expect(rows[0].fee).toBeCloseTo(16.8);
  });
});

describe('sync', () => {
  const notification = (id, type, time, transaction = {}) => ({
    notificationUUID: id,
    notificationType: type,
    signedDate: Date.parse(time),
    transaction: { productId: 'acode_pro_new', price: 1000_000, currency: 'INR', purchaseDate: Date.parse(time), ...transaction },
  });
  const services = (changes = {}) => ({
    db,
    now: NOW,
    getRates: async () => ({ rates: { INR: 1 } }),
    downloadReport: vi.fn(async (year, month, type) => {
      if (type === 'earnings') return year === 2026 && month === 11 ? missing : [earning('Charge', 10)];
      return month === 12 ? [sale('2026-12-05T12:00:00Z', 100)] : [sale('2026-11-05T12:00:00Z', 100)];
    }),
    askAppStore: async (_environment, ask) => ask({ getNotificationHistory: async () => ({ notificationHistory: [], hasMore: false }) }),
    readNotification: async (payload) => payload,
    ...changes,
  });
  const history = (...list) => ({
    askAppStore: async (_environment, ask) =>
      ask({ getNotificationHistory: async () => ({ notificationHistory: list.map((signedPayload) => ({ signedPayload })), hasMore: false }) }),
  });
  const periods = (store) =>
    Object.fromEntries(
      db
        .prepare('SELECT period, source FROM store_sales_period WHERE store = ? ORDER BY period')
        .all(store)
        .map(({ period, source }) => [period, source]),
    );

  it('loads exact months once, and estimates again until their report is there', async () => {
    const first = services();
    await syncStoreSales(first);
    const months = periods('google_play');
    expect(Object.keys(months)).toHaveLength(48);
    expect(months).toMatchObject({ '2023-01': 'earnings', '2026-10': 'earnings', '2026-11': 'sales', '2026-12': 'sales' });

    const second = services({
      downloadReport: vi.fn(async (_y, month, type) => (type === 'earnings' ? [earning('Charge', 90)] : first.downloadReport(2026, month, type))),
    });
    await syncStoreSales(second);
    // Only November is asked for again.
    expect(second.downloadReport.mock.calls.filter(([, , type]) => type === 'earnings')).toEqual([[2026, 11, 'earnings']]);
    expect(periods('google_play')['2026-11']).toBe('earnings');
    // Replaced, not added.
    expect(db.prepare("SELECT SUM(revenue) FROM store_sales_day WHERE period = '2026-11'").pluck().get()).toBe(90);
  });

  it('keeps what is there if a store fails, still asks the other one, and says so', async () => {
    await syncStoreSales(services());
    const before = db.prepare('SELECT COUNT(*) FROM store_sales_day').pluck().get();
    const failing = services({
      downloadReport: async () => {
        throw new Error('No access');
      },
      ...history(notification('a', 'ONE_TIME_CHARGE', '2026-12-10T00:00:00Z')),
    });
    await expect(syncStoreSales(failing)).rejects.toThrow('Google Play: No access');
    expect(db.prepare("SELECT COUNT(*) FROM store_sales_day WHERE store = 'google_play'").pluck().get()).toBe(before);
    expect(periods('app_store')).toEqual({ '2026-12': 'notifications' });
  });

  it('loads the exact months also without exchange rates, and says what failed', async () => {
    const abroad = services({ getRates: async () => null });
    const { downloadReport } = abroad;
    abroad.downloadReport = async (year, month, type) =>
      type === 'sales' && month === 12 ? [sale('2026-12-05T12:00:00Z', 2, { 'Currency of Sale': 'USD' })] : downloadReport(year, month, type);
    await expect(syncStoreSales(abroad)).rejects.toThrow('Google Play: No exchange rate for USD');
    const months = periods('google_play');
    expect(months).toMatchObject({ '2023-01': 'earnings', '2026-10': 'earnings', '2026-11': 'sales' });
    expect(months).not.toHaveProperty('2026-12');

    db.exec('DELETE FROM store_sales_period');
    const broken = services({
      downloadReport: vi.fn(async (year, month, type) => {
        if (type === 'sales') throw new Error('Broken report');
        return downloadReport(year, month, type);
      }),
    });
    await expect(syncStoreSales(broken)).rejects.toThrow('Google Play: Broken report');
    expect(Object.keys(periods('google_play'))).toHaveLength(46);
    // Each one is only asked for once.
    expect(broken.downloadReport.mock.calls.filter(([, , type]) => type === 'sales')).toHaveLength(2);
  });

  it('says why the App Store refused, also if the error has no message', async () => {
    const refused = (error) =>
      syncStoreSales(
        services({
          askAppStore: async () => {
            throw error;
          },
        }),
      );
    await expect(refused(new APIException(429, 4290000, 'Rate limit exceeded.'))).rejects.toThrow(/App Store: .*429 4290000 Rate limit exceeded\./);
    await expect(refused(new VerificationException(VerificationStatus.INVALID_CERTIFICATE))).rejects.toThrow(/App Store: .*INVALID_CERTIFICATE/);
  });

  it('keeps the last hours of a month while the report that has them is missing', async () => {
    const now = Date.parse('2027-01-02T12:00:00Z');
    let january = [sale('2027-01-01T03:00:00Z', 70)];
    let december = [sale('2026-12-05T12:00:00Z', 100)];
    const run = () =>
      syncStoreSales(
        services({
          now,
          downloadReport: async (year, month, type) => {
            if (type === 'earnings') return year === 2026 && month === 12 ? missing : [earning('Charge', 10)];
            return year === 2027 ? january : december;
          },
        }),
      );
    const days = () => db.prepare("SELECT day, revenue FROM store_sales_day WHERE period = '2026-12' ORDER BY day").all();
    await run();
    expect(days()).toEqual([
      { day: '2026-12-05', revenue: 100 },
      { day: '2027-01-01', revenue: 70 },
    ]);
    january = missing;
    december = [sale('2026-12-05T12:00:00Z', 120)];
    await run();
    expect(days()).toEqual([
      { day: '2026-12-05', revenue: 120 },
      { day: '2027-01-01', revenue: 70 },
    ]);
    // An empty report is an answer, and a missing one isn't.
    january = [];
    await run();
    expect(days()).toEqual([{ day: '2026-12-05', revenue: 120 }]);
  });

  it('warns about months without a sales report, but not about one that began in the last 24 hours', async () => {
    // The log of the server is loaded with `require`, which the mock above doesn't reach, so it prints.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let december = [sale('2026-12-05T12:00:00Z', 100)];
    const run = (time) =>
      syncStoreSales(
        services({
          now: Date.parse(time),
          downloadReport: async (year, month, type) => {
            if (type === 'earnings') return year === 2026 && month === 12 ? missing : [earning('Charge', 10)];
            return year === 2027 ? missing : december;
          },
        }),
      );
    const warnings = () => warn.mock.calls.splice(0).map(([line]) => line.split('  ').slice(-2).join('  '));
    // January begins at 08:00 UTC, which is midnight in Pacific time.
    await run('2027-01-01T09:20:00Z');
    await run('2027-01-02T07:59:00Z');
    expect(warnings()).toEqual([]);
    await run('2027-01-02T08:00:00Z');
    expect(warnings()).toEqual(['Sales reports of Google Play are missing  months=2027-01']);
    expect(periods('google_play')).toMatchObject({ '2026-12': 'sales', '2026-11': 'earnings' });
    expect(periods('google_play')['2027-01']).toBeUndefined();
    // An older month should have one at any time.
    december = missing;
    await run('2027-01-01T09:20:00Z');
    expect(warnings()).toEqual(['Sales reports of Google Play are missing  months=2026-12']);
    await run('2027-01-02T09:20:00Z');
    expect(warnings()).toEqual(['Sales reports of Google Play are missing  months="2027-01, 2026-12"']);
    expect(error).not.toHaveBeenCalled();
  });

  it('counts purchases of Pro in the App Store and their refunds once, and nothing else', async () => {
    const list = [
      notification('a', 'ONE_TIME_CHARGE', '2026-11-10T00:00:00Z'),
      notification('a', 'ONE_TIME_CHARGE', '2026-11-10T00:00:00Z'),
      notification('b', 'ONE_TIME_CHARGE', '2026-12-10T00:00:00Z'),
      notification('c', 'REFUND', '2026-12-11T00:00:00Z', { purchaseDate: Date.parse('2026-11-10T00:00:00Z') }),
      notification('d', 'ONE_TIME_CHARGE', '2026-12-12T00:00:00Z', { productId: 'gold' }),
      notification('e', 'ONE_TIME_CHARGE', '2026-12-12T00:00:00Z', { inAppOwnershipType: 'FAMILY_SHARED' }),
      notification('f', 'TEST', '2026-12-13T00:00:00Z'),
    ];
    for (let run = 0; run < 2; run++) await syncStoreSales(services(history(...list)));
    expect(
      db.prepare("SELECT day, product, orders, refunds, revenue, fee FROM store_sales_day WHERE store = 'app_store' ORDER BY day").all(),
    ).toEqual([
      { day: '2026-11-10', product: 'pro', orders: 1, refunds: 0, revenue: 1000, fee: 150 },
      { day: '2026-12-10', product: 'pro', orders: 1, refunds: 0, revenue: 1000, fee: 150 },
      { day: '2026-12-11', product: 'pro', orders: 0, refunds: 1, revenue: -1000, fee: -150 },
    ]);
    // Nobody knows what was sold before the first notification.
    expect(periods('app_store')).toEqual({ '2026-11': 'notifications', '2026-12': 'notifications' });
  });

  it('reads the whole history of the App Store, however long, but not the same page forever', async () => {
    const pages = 250;
    const paged = (nextToken) => ({
      askAppStore: async (_environment, ask) =>
        ask({
          getNotificationHistory: async (token) => {
            const page = Number(token || 0);
            return {
              notificationHistory: [{ signedPayload: notification(`n${page}`, 'ONE_TIME_CHARGE', '2026-12-10T00:00:00Z') }],
              hasMore: page + 1 < pages,
              paginationToken: nextToken(page),
            };
          },
        }),
    });
    await syncStoreSales(services(paged((page) => String(page + 1))));
    const orders = () => db.prepare("SELECT SUM(orders) FROM store_sales_day WHERE store = 'app_store'").pluck().get();
    expect(orders()).toBe(pages);
    for (const token of [() => '1', () => undefined]) {
      await expect(syncStoreSales(services(paged(token)))).rejects.toThrow('did not send the next page');
      expect(orders()).toBe(pages);
    }
  });

  it('keeps months of the App Store that its history no longer has', async () => {
    await syncStoreSales(services(history(notification('a', 'ONE_TIME_CHARGE', '2026-11-10T00:00:00Z'))));
    const later = Date.parse('2027-07-15T00:00:00Z');
    await syncStoreSales(services({ now: later, ...history(notification('z', 'ONE_TIME_CHARGE', '2027-07-01T00:00:00Z')) }));
    expect(db.prepare("SELECT day FROM store_sales_day WHERE store = 'app_store' ORDER BY day").pluck().all()).toEqual(['2026-11-10', '2027-07-01']);
  });
});
