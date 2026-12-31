// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';

const charts = new Map();
class Chart {
  static defaults = { font: {}, plugins: { tooltip: {} } };
  static instances = {};
  static getChart = (canvas) => charts.get(canvas);
  constructor(canvas, config) {
    Object.assign(this, config, { config });
    charts.set(canvas, this);
  }
  isDatasetVisible = () => true;
  update() {}
  destroy() {}
}

/** Loads the real files of the tab with everything they import, except Chart.js and styles. */
const modules = new Map();
function load(name, from = 'client') {
  if (name === 'chart.js/auto') return { __esModule: true, default: Chart };
  if (name.endsWith('.scss')) return {};
  if (name.startsWith('html-tag-js')) return require(name);
  const base = name.startsWith('.') ? path.join(from, name) : path.join('client', name);
  const file = [`${base}.js`, path.join(base, 'index.js')].find((candidate) => fs.existsSync(candidate));
  if (modules.has(file)) return modules.get(file).exports;
  const module = { exports: {} };
  modules.set(file, module);
  const { code } = transformSync(fs.readFileSync(file, 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  });
  vm.runInThisContext(`(function (module, exports, require, tag) {${code}\n})`)(
    module,
    module.exports,
    (next) => load(next, path.dirname(file)),
    tag,
  );
  return module.exports;
}
let Revenue;
let revenueSeries;
let describeTrend;
let formatCompactUsd;

const HOUR = 3_600_000;
const store = (name, revenue, profit) => ({
  store: name,
  revenue,
  fees: revenue - profit,
  developers: 0,
  orders: revenue ? 1 : 0,
  refunds: 0,
  profit,
});
const summary = (scale, extra = {}) => ({
  revenue: 1000 * scale,
  profit: 700 * scale,
  fees: 200 * scale,
  developers: 90 * scale,
  downloads: 10 * scale,
  orders: 3 * scale,
  refunds: 1,
  unknownOrders: 0,
  products: {
    plugins: [store('play', 100 * scale, 10 * scale), store('website', 0, 0)],
    pro: [store('play', 500 * scale, 400 * scale), store('apple', 100, 85), store('website', 0, 0)],
    sponsors: [store('play', 0, 0), store('apple', 0, 0), store('website', 300 * scale, 290 * scale)],
    other: [store('play', 0, 0)],
  },
  ...extra,
});
const bar = { revenue: 10, profit: 7, fees: 2, developers: 1, plugins: 5, pro: 5, sponsors: 0, other: 0 };
let answer;
let ok;
let root;
let lifecycle;

beforeEach(async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  ({ default: Revenue, revenueSeries } = load('pages/admin/revenue'));
  ({ describeTrend } = load('components/ui/card'));
  ({ formatCompactUsd } = load('lib/formatNumber'));
  const recent = new Date(Date.now() - HOUR).toISOString();
  ok = true;
  answer = {
    periods: Object.fromEntries([1, 7, 30, 365].map((days) => [days, { current: summary(days), previous: summary(days / 2) }])),
    daily: Array.from({ length: 365 }, (_, index) => ({ day: new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10), ...bar })),
    monthly: Array.from({ length: 12 }, (_, index) => ({ month: `2026-${String(index + 1).padStart(2, '0')}`, ...bar })),
    stores: {
      loading: false,
      google: { syncedAt: recent, estimated: [], hasThisMonth: true, hasOlderMonths: true },
      apple: { syncedAt: recent, since: '2026-12' },
    },
  };
  answer.periods[365].current.unknownOrders = 2;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url) =>
      url.endsWith('/usd') ? { ok: true, json: async () => ({ rate: 0.01 }) } : { ok, status: ok ? 200 : 500, json: async () => answer },
    ),
  );
  await mount();
});
afterEach(() => {
  lifecycle.abort();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function mount() {
  lifecycle?.abort();
  lifecycle = new AbortController();
  root = Revenue({ signal: lifecycle.signal });
  document.body.replaceChildren(root);
  await vi.waitFor(() => expect(root.querySelector('[data-item="split"]') || !ok).toBeTruthy());
}
const text = (item) => root.querySelector(`[data-item="${item}"]`).textContent.replace(/\s+/g, ' ');
const notices = () => [...root.querySelectorAll('.notice')].map((notice) => notice.textContent);
const choose = (label) => [...root.querySelectorAll('.segments button')].find((button) => button.textContent.trim() === label).click();

it('shows 30 days at first, and other periods without another request', () => {
  expect(text('card-revenue')).toContain('₹30K');
  expect(text('card-revenue')).toContain('▲ 100%');
  expect(text('card-margin')).toContain('70%');
  expect(text('product-pro')).toContain('App Store · 1 sale');
  expect(notices()).toEqual([]);
  const requests = fetch.mock.calls.length;
  choose('1 day');
  // Today is not over, so it has no trend.
  expect(text('card-revenue')).toContain('Today, ₹500 yesterday');
  expect(text('card-revenue')).not.toContain('%');
  choose('1 year');
  expect(text('card-revenue')).toContain('₹365K');
  expect(notices()).toEqual([expect.stringContaining('2 plugin orders')]);
  expect(fetch.mock.calls.length).toBe(requests);
});

it('says which store is missing or could not be updated', async () => {
  answer.stores = {
    google: { syncedAt: new Date(Date.now() - 50 * HOUR).toISOString(), estimated: [], hasThisMonth: true, hasOlderMonths: true },
    apple: { syncedAt: null, since: null },
  };
  await mount();
  expect(notices()).toEqual([
    expect.stringContaining('Pro in the App Store is missing: Apple has not reported a sale yet'),
    expect.stringContaining('Sales on Google Play could not be updated since 2 days ago'),
  ]);
});

it('says once that nothing is loaded yet, or that it is being loaded', async () => {
  answer.stores = {
    loading: false,
    google: { syncedAt: null, estimated: [], hasThisMonth: false, hasOlderMonths: false },
    apple: { syncedAt: null, since: null },
  };
  await mount();
  expect(notices()).toEqual([expect.stringContaining('Pro on Google Play and in the App Store is missing until its sales are loaded')]);
  answer.stores.loading = true;
  await mount();
  expect(notices()).toEqual([expect.stringContaining('Sales in the stores are being loaded')]);
  // The App Store comes last.
  Object.assign(answer.stores.google, { syncedAt: new Date().toISOString(), hasThisMonth: true, hasOlderMonths: true });
  await mount();
  expect(notices()).toEqual([expect.stringContaining('Sales in the stores are being loaded')]);
  // Every other run.
  answer.stores.apple.syncedAt = new Date().toISOString();
  await mount();
  expect(notices()).toEqual([]);
});

it('says that this month is missing, also if older months were just updated', async () => {
  answer.stores.google.hasThisMonth = false;
  await mount();
  expect(notices()).toEqual([expect.stringContaining('Pro on Google Play is missing for this month')]);
  answer.stores.google.hasOlderMonths = false;
  await mount();
  expect(notices()).toEqual([expect.stringContaining('missing for this month and some older months')]);
  answer.stores.google.hasThisMonth = true;
  await mount();
  expect(notices()).toEqual([expect.stringContaining('missing for some older months')]);
  answer.stores.loading = true;
  await mount();
  expect(notices()).toEqual([expect.stringContaining('Sales in the stores are being loaded')]);
});

it('keeps the numbers when a refresh fails, and says so when there are none', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  ok = false;
  root.refreshButton.click();
  await vi.waitFor(() => expect(root.refreshButton.dataset.state).toBe('error'));
  expect(text('card-revenue')).toContain('₹30K');
  await mount();
  await vi.waitFor(() => expect(root.textContent).toContain('Failed to load the revenue'));
});

it('has other products only if there are any', () => {
  expect(root.querySelector('[data-item="product-other"]')).toBeNull();
  expect(revenueSeries([{ other: 0 }]).map(({ key }) => key)).toEqual(['plugins', 'pro', 'sponsors']);
  expect(revenueSeries([{ other: 0 }, { other: 5 }]).at(-1).key).toBe('other');
});

it('compares only with a gain, and writes losses in dollars', () => {
  expect(describeTrend({ count: 1000, previous: -200 })).toBeNull();
  expect(describeTrend({ count: -100, previous: 200 })).toEqual({ direction: 'down', text: '▼ 150%' });
  expect(formatCompactUsd(-1200)).toBe('-$1.2K');
});

it('moves the numbers of a chart that can not be zoomed out of the canvas on phones, too', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {} }));
  const { drawChart, providerStatusChartConfig } = load('components/ui/charts');
  const canvas = document.createElement('canvas');
  const box = document.createElement('div');
  box.append(canvas);
  document.body.append(box);
  const rows = [
    { provider: 'google_play', status: 'Successful', count: 3 },
    { provider: 'razorpay', status: 'Successful', count: 2 },
    { provider: 'razorpay', status: 'Failed', count: 1 },
  ];
  drawChart(canvas, () => providerStatusChartConfig(rows), 'Orders by provider');
  const { options, shown } = Chart.getChart(canvas).config;
  expect(shown).toBeUndefined();
  expect(options.plugins.legend.display).toBe(false);
  expect(options.plugins.tooltip.enabled).toBe(false);
  expect(box.querySelector('.chart-readout').textContent).toBe('6Last 30 days');
  expect([...box.querySelectorAll('.chart-readout-series')].map((item) => item.textContent)).toEqual(['Successful5', 'Failed1']);
  // A single status keeps its name.
  drawChart(canvas, () => providerStatusChartConfig(rows.slice(0, 2)), 'Orders by provider');
  expect([...box.querySelectorAll('.chart-readout-series')].map((item) => item.textContent)).toEqual(['Successful5']);
});
