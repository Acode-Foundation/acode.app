// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import createRefreshButton from '../../client/components/refreshButton';
import { createChartSafely } from '../../client/lib/dashboardCharts';
import * as formatNumber from '../../client/lib/formatNumber';
import * as empty from '../../client/pages/admin/empty';
import * as ui from '../../client/pages/admin/ui';

// Render the actual dashboard with a stand-in for Chart.js.
const compile = (name) =>
  transformSync(fs.readFileSync(`client/pages/admin/${name}.js`, 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  }).code;
const sources = Object.fromEntries(
  ['card', 'segments', 'masonry', 'charts', 'board', 'userGrowth', 'dashboard'].map((name) => [`./${name}`, compile(name)]),
);
const CHARTS = 5;
const point = { start: '2026-12-01', count: 3, total: 10 };
const month = { month: '2026-12', plugins: 60, googlePlay: 40, pro: 200, sponsors: 300, payments: 50 };
const insights = {
  users: {
    today: 1,
    month: { count: 12, previous: 10 },
    pro: 2,
    signedIn: 3,
    developers: 4,
    verified: 1,
    growth: { day: [point], week: [point], month: [point, { ...point, count: 7 }], year: [point] },
    signIn: [{ name: 'Google', count: 5 }],
  },
  plugins: {
    added: { count: 1, previous: 0 },
    status: { pending: 1 },
    downloads: { month: { count: 5, previous: 10 }, daily: [{ day: '2026-12-01', count: 5 }] },
    reviews: { total: 2, month: { count: 1, previous: 0 } },
    trending: [{ id: 'a', name: '<b>Plugin</b>', count: 5 }],
    bestSelling: [],
    editors: [],
  },
  sponsors: { active: 1, total: 2, revenue: 300 },
  payments: {
    developers: 1,
    unpaid: { amount: 5, developers: 1 },
    monthly: [month],
    paid: { count: 1, amount: 5 },
    initiated: { count: 0, amount: 0 },
    none: { count: 0, amount: 0 },
  },
  revenue: { monthly: [month], orders: 3, pro: 200 },
  recent: { users: [], orders: [], reviews: [] },
};
const response = (data) => ({ ok: true, json: async () => data });
let lifecycle;
let root;
let charts;
let live;
let users;
let failing;

beforeEach(async () => {
  lifecycle = new AbortController();
  charts = new Map();
  users = 10;
  failing = false;
  class Chart {
    constructor(canvas, config) {
      this.config = config;
      this.data = config.data;
      this.update = vi.fn();
      this.destroy = vi.fn(() => charts.delete(canvas));
      charts.set(canvas, this);
    }
    static getChart(canvas) {
      return charts.get(canvas);
    }
  }
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url) => {
      if (failing) return { ok: false, status: 500 };
      if (url.endsWith('/insights/dashboard')) return response(insights);
      if (url.endsWith('/analytics')) return response({ topDevelopers: [], providerStatus: [] });
      if (url.endsWith('/attention')) return response({ updates: 1, holds: 0 });
      if (url.endsWith('/usd')) return { ok: false, status: 503 };
      return response({ users });
    }),
  );
  const modules = {
    'chart.js/auto': { default: Chart },
    'components/refreshButton': { default: createRefreshButton },
    'lib/dashboardCharts': { createChartSafely, drawBarValueLabels: vi.fn(), drawCrosshair: vi.fn() },
    'lib/formatNumber': formatNumber,
    'lib/relativeTime': { since: () => 'now' },
    './empty': empty,
    './ui': ui,
    './live': {
      default: (options) => {
        live = options;
      },
    },
  };
  const load = (name) => {
    if (!modules[name]) {
      const module = { exports: {} };
      vm.runInNewContext(sources[name], {
        module,
        exports: module.exports,
        require: load,
        tag,
        console,
        document,
        window,
        fetch: (...args) => fetch(...args),
      });
      modules[name] = module.exports;
    }
    return { __esModule: true, ...modules[name] };
  };
  root = load('./dashboard').default({ signal: lifecycle.signal });
  document.body.replaceChildren(root);
  await vi.waitFor(() => expect(charts.size).toBe(CHARTS));
  await vi.waitFor(() => expect(root.refreshButton.disabled).toBe(false));
});

afterEach(() => {
  lifecycle.abort();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const card = (id) => root.querySelector(`[data-item="card-${id}"]`);
const value = (id) => card(id).querySelector('.primary-value').textContent;

it('keeps the content while refreshing and updates the charts without replaying their animations', async () => {
  const previous = [...charts.values()];
  const canvases = [...root.querySelectorAll('canvas')];
  users = 20;
  root.refreshButton.click();
  expect(value('users')).toBe('10');
  await vi.waitFor(() => expect(value('users')).toBe('20'));
  expect([...charts.values()]).toEqual(previous);
  expect([...root.querySelectorAll('canvas')]).toEqual(canvases);
  for (const chart of previous) {
    expect(chart.destroy).not.toHaveBeenCalled();
    expect(chart.update).toHaveBeenCalledWith('none');
  }
  const ids = [...root.children].map(({ dataset }) => dataset.item);
  expect(new Set(ids).size).toBe(ids.length);
});

it('opens the section of a card and of a chart', () => {
  for (const [id, tab] of [
    ['users', 'users'],
    ['updates', 'updates'],
    ['paid', 'payments'],
    ['sponsors', 'sponsors'],
  ]) {
    expect(card(id).dataset.openTab).toBe(tab);
    expect(card(id).getAttribute('href')).toBe(`/admin?tab=${tab}`);
  }
  for (const item of root.children) expect(item.matches('[data-open-tab]') || item.querySelector('h3 [data-open-tab]')).toBeTruthy();
});

it('adds up the revenue of all sources and compares with the period before', () => {
  expect(value('revenue')).toBe('₹600');
  expect(card('newUsers').querySelector('.card-trend').textContent.trim()).toBe('▲ 20%');
  expect(card('downloads').querySelector('.card-trend').textContent.trim()).toBe('▼ 50%');
});

it('shows names as text', () => {
  expect(root.querySelector('[data-item="trending"] .bar-list-name').textContent).toBe('<b>Plugin</b>');
  expect(root.querySelector('[data-item="trending"] b')).toBeNull();
});

it('switches the period and the numbers of the growth chart', () => {
  const growth = root.querySelector('[data-item="growth"]');
  const chart = charts.get(growth.querySelector('canvas'));
  const choose = (text) => [...growth.querySelectorAll('.segments button')].find((button) => button.textContent.trim() === text).click();
  expect([...chart.data.datasets[0].data]).toEqual([3]);
  choose('Months');
  expect([...chart.data.datasets[0].data]).toEqual([3, 7]);
  choose('Total');
  expect([...chart.data.datasets[0].data]).toEqual([10, 10]);
});

it('shows pushed totals and keeps the focus and the charts', () => {
  const previous = [...charts.values()];
  expect(live.topic).toBe('dashboard');
  expect(live.isActive()).toBe(true);
  card('users').focus();
  const untouched = card('holds');
  live.onData({ users: 11 });
  expect(value('users')).toBe('11');
  expect(document.activeElement).toBe(card('users'));
  expect(card('holds')).toBe(untouched);
  expect([...charts.values()]).toEqual(previous);
  root.remove();
  expect(live.isActive()).toBe(false);
});

it('keeps the last successful dashboard when a refresh fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  failing = true;
  root.refreshButton.click();
  await vi.waitFor(() => expect(root.refreshButton.dataset.state).toBe('error'));
  expect(value('users')).toBe('10');
  expect(charts.size).toBe(CHARTS);
});

it('destroys the charts and ignores late responses after leaving the page', async () => {
  users = 20;
  root.refreshButton.click();
  lifecycle.abort();
  expect(charts.size).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(value('users')).toBe('10');
  expect(charts.size).toBe(0);
});

it('recovers a failed chart in its original canvas', async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const canvas = root.querySelector('canvas');
  const original = charts.get(canvas);
  original.update.mockImplementationOnce(() => {
    throw new Error('Chart failed');
  });
  root.refreshButton.click();
  await vi.advanceTimersByTimeAsync(500);
  expect(original.destroy).toHaveBeenCalledOnce();
  expect(canvas.isConnected).toBe(true);
  expect(canvas.parentElement.querySelector('.chart-error').textContent).toBe('Chart unavailable');
  await vi.advanceTimersByTimeAsync(5000);
  root.refreshButton.click();
  await vi.advanceTimersByTimeAsync(500);
  expect(canvas.parentElement.querySelector('.chart-error')).toBeNull();
  expect(charts.get(canvas)).toBeDefined();
  expect(charts.size).toBe(CHARTS);
});
