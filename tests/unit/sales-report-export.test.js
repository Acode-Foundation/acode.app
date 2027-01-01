import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Router } from 'express';
import loadWithDb from './fixtures/loadWithDb.cjs';

const csvToJSON = require('csvtojson');

let dir;
let connection;
let report;
let downloadReport;
let exportCsv;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acode-report-export-'));
  downloadReport = vi.fn(async () => report);
  const loaded = loadWithDb(':memory:', { 'lib/downloadGr.js': (...args) => downloadReport(...args) });
  connection = loaded.db;
  // Without a folder it would write to the documents of whoever runs the tests.
  exportCsv = (year, month, type) => loaded.load('lib/downloadSalesCsv.js')(year, month, type, dir);
});
afterEach(() => {
  connection.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const sale = (amount, id = 'GPA.1') => ({
  'Order Number': id,
  'Order Charged Date': '2025-10-01',
  'Product Title': 'Plugin',
  'SKU ID': 'plugin_1',
  'City of Buyer': 'City',
  'State of Buyer': 'State',
  'Country of Buyer': 'IN',
  'Charged Amount': amount,
});
const lines = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').slice(1);

it('removes every thousands separator from an amount, also when adding up an order', async () => {
  report = [sale('1,234,567.89'), sale('1,000,000.11', 'GPA.2'), sale('2,000,000.00', 'GPA.2'), sale('99.00', 'GPA.3')];
  expect(lines(await exportCsv(2025, 10, 'sales')).map((line) => line.split(',').slice(7))).toEqual([['1234567.89'], ['3000000.11'], ['99.00']]);
});

it('does the same for the amounts of earnings', async () => {
  const earning = (amount) => ({
    Description: 'GPA.1',
    'Transaction Date': 'Oct 1, 2025',
    'Product Title': 'P',
    'Amount (Merchant Currency)': amount,
  });
  report = [earning('1,234.50'), earning('-185.18')];
  expect(lines(await exportCsv(2025, 10, 'earnings'))).toEqual(['GPA.1,Oct 1 2025,P,1049.32']);
});

it('keeps texts with commas, quotes and line breaks in their column, and formulas as texts', async () => {
  const titles = ['HTML, CSS', 'The "best"', 'Two\nlines', '=HYPERLINK("http://example.com","open")', '-1+2'];
  report = titles.map((title, i) => ({ ...sale('-5.00', `GPA.${i}`), 'Product Title': title, 'City of Buyer': 'Washington, D.C.' }));
  const rows = await csvToJSON().fromFile(await exportCsv(2025, 10, 'sales'));
  expect(rows.map((row) => row.Product)).toEqual([...titles.slice(0, 3), `'${titles[3]}`, `'${titles[4]}`]);
  for (const row of rows) expect(row).toMatchObject({ 'City of Buyer': 'Washington, D.C.', 'Amount in Buyer Currency': '-5.00' });
});

it.each(['sales', 'earnings'])('refuses to write a file for %s that Google has not published', async (type) => {
  report = Object.assign([], { missing: true });
  await expect(exportCsv(2025, 9, type)).rejects.toMatchObject({
    code: 'REPORT_MISSING',
    message: `Google has not published the ${type} report of 2025-09.`,
  });
  expect(fs.readdirSync(dir)).toEqual([]);
});

it('writes a file without rows for a published report without sales', async () => {
  report = [];
  expect(lines(await exportCsv(2025, 10, 'sales'))).toEqual([]);
});

describe('GET /api/admin/reports/:year/:month', () => {
  async function request(year, month, type) {
    const source = fs.readFileSync(new URL('../../server/apis/admin.js', import.meta.url), 'utf8');
    const dependencies = Object.fromEntries([...source.matchAll(/require\('([^']+)'\)/g)].map(([, name]) => [name, {}]));
    Object.assign(dependencies, {
      'node:path': path,
      express: { Router },
      '../lib/log': () => ({}),
      '../lib/adminInsights': { createInsights: () => ({}) },
      '../lib/adminSync': { createSyncInsights: () => ({}) },
      '../lib/adminCron': { createCronInsights: () => ({}) },
      '../lib/adminBackups': { createBackupInsights: () => ({}) },
      '../lib/adminHealth': { createHealth: () => ({}) },
      '../lib/storage': { createStorage: () => ({}) },
      '../lib/settingsDocument': { LIMITS: {} },
      '../lib/downloadSalesCsv': exportCsv,
    });
    const module = { exports: {} };
    vm.runInNewContext(source, { __dirname: dir, module, require: (name) => dependencies[name] });
    const res = { statusCode: 200, status: (code) => Object.assign(res, { statusCode: code }), send: vi.fn(), download: vi.fn() };
    const { route } = module.exports.stack.find((layer) => layer.route?.path === '/reports/:year/:month');
    await route.stack[0].handle({ params: { year, month }, query: { type } }, res);
    return res;
  }

  it('says that a report is not published yet', async () => {
    report = Object.assign([], { missing: true });
    const res = await request('2025', '9');
    expect(res.statusCode).toBe(404);
    expect(res.send).toHaveBeenCalledWith({ error: 'Google has not published the sales report of 2025-09.' });
    expect(res.download).not.toHaveBeenCalled();
  });

  it('sends a published one, also for a month with a zero in front', async () => {
    report = [sale('1.00')];
    const res = await request('2025', '09');
    expect(downloadReport).toHaveBeenCalledWith(2025, 9, 'sales');
    expect(res.download).toHaveBeenCalledWith(path.join(dir, 'sales-2025-9.csv'));
  });

  it.each([
    ['2025', '0'],
    ['2025', '13'],
    ['2025', 'x'],
    ['../2025', '1'],
  ])('refuses %s/%s before asking Google', async (year, month) => {
    const res = await request(year, month);
    expect(res.statusCode).toBe(400);
    expect(downloadReport).not.toHaveBeenCalled();
  });

  it('leaves other errors to the error handler', async () => {
    downloadReport.mockRejectedValue(new Error('Google is down'));
    await expect(request('2025', '9')).rejects.toThrow('Google is down');
  });
});
