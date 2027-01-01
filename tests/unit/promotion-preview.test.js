// @vitest-environment jsdom
import Chart from 'chart.js/auto';
import confirm from '../../client/components/dialogs/confirm';
import watchLive from '../../client/pages/admin/live';
import { clickRate } from '../../client/pages/admin/promotionAnalytics';
import Promotions from '../../client/pages/admin/promotions';

vi.mock('../../client/components/dialogs/confirm', () => ({ default: vi.fn() }));
vi.mock('../../client/pages/admin/live', () => ({ default: vi.fn() }));
vi.mock('chart.js/auto', () => {
  const instances = new Map();
  return {
    default: class {
      static defaults = { font: {}, plugins: { tooltip: {} } };
      constructor(canvas, config) {
        this.canvas = canvas;
        this.config = config;
        this.data = config.data;
        this.setDatasetVisibility = vi.fn();
        this.isDatasetVisible = () => true;
        this.update = vi.fn();
        instances.set(canvas, this);
      }
      destroy() {
        instances.delete(this.canvas);
      }
      static getChart = (canvas) => instances.get(canvas);
      static count = () => instances.size;
    },
  };
});
vi.mock('../../client/components/input', async () => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const { transformSync } = await import('@babel/core');
  const { default: tag } = await import('html-tag-js');
  const { default: Reactive } = await import('html-tag-js/reactive');
  const { code } = transformSync(readFileSync('client/components/input/index.js', 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  });
  const module = { exports: {} };
  runInNewContext(code, {
    module,
    exports: module.exports,
    tag,
    require: (name) => {
      if (name === './style.scss') return {};
      if (name === 'html-tag-js/reactive') return Reactive;
      throw new Error(`Unexpected import ${name}`);
    },
  });
  return module.exports;
});

let root;
let lifecycle;
let failSave;
let requestCounts;
const requests = {
  total: { requests: 500 },
  recent: { requests: 450 },
  daily: [
    { day: '2026-10-22', requests: null },
    { day: '2026-10-23', requests: 450 },
  ],
  origins: [{ name: 'https://localhost', requests: 450 }],
};
const promotion = {
  id: 'test-promotion',
  label: 'Example',
  url: 'https://example.com',
  icon: 'https://example.com/icon.png',
  link_text: 'A useful app',
  archived: 0,
  analytics: {
    total: { impressions: 30, clicks: 9 },
    recent: { impressions: 30, clicks: 9 },
    daily: [
      { day: '2026-10-22', impressions: null, clicks: 4 },
      { day: '2026-10-23', impressions: 30, clicks: 5 },
    ],
    origins: [
      // Three of its clicks are from before impressions were counted.
      { name: 'https://localhost', impressions: 7, clicks: 4, ratedClicks: 1 },
      { name: 'https://acode.app', impressions: 7, clicks: 3 },
      { name: 'acode://localhost', impressions: 7, clicks: 1 },
      { name: 'https://other.example', impressions: 7, clicks: 1 },
    ],
  },
};

beforeEach(async () => {
  window.matchMedia = () => ({ matches: false });
  failSave = false;
  requestCounts = requests;
  confirm.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, options) => {
      if (options?.method === 'PUT') {
        if (failSave) return { ok: false, json: async () => ({ error: 'Save failed' }) };
        return { ok: true, json: async () => ({ promotion: { ...JSON.parse(options.body).promotion, id: promotion.id } }) };
      }
      if (url.endsWith('/requests')) return { ok: Boolean(requestCounts), json: async () => structuredClone(requestCounts) };
      return { ok: true, json: async () => (url.includes('archived') ? [] : [structuredClone(promotion)]) };
    }),
  );
  lifecycle = new AbortController();
  root = Promotions({ signal: lifecycle.signal });
  document.body.replaceChildren(root);
  await vi.waitFor(() => expect(root.querySelector('.promotion-card')).not.toBeNull());
});
afterEach(() => {
  lifecycle.abort();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
const click = (label) =>
  [...root.querySelectorAll('button')].find((button) => button.textContent === label || button.getAttribute('aria-label') === label).click();
const writes = () => fetch.mock.calls.filter(([, options]) => options?.method === 'PUT');

it('toggles additional mobile analytics without hiding sources or making requests', () => {
  const section = root.querySelector('.promotion-analytics');
  const toggle = section.querySelector('.promotion-analytics-toggle');
  const targets = toggle
    .getAttribute('aria-controls')
    .split(' ')
    .map((id) => document.getElementById(id));
  expect(targets).toHaveLength(3);
  expect(targets.every((target) => section.contains(target))).toBe(true);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  click('More analytics');
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(section.classList.contains('is-expanded')).toBe(true);
  click('Less analytics');
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(section.classList.contains('is-expanded')).toBe(false);
  expect(section.querySelector('.promotion-breakdowns > div').classList.contains('promotion-breakdown-detail')).toBe(false);
  expect(writes()).toHaveLength(0);
});

it('shows clicks, or impressions once they are chosen, but never both in one chart', async () => {
  const chart = () => Chart.getChart(root.querySelector('.promotion-card canvas'));
  const lines = () => chart().config.data.datasets.map(({ label, data }) => [label, data]);
  const pressed = () => [...root.querySelectorAll('[data-metric][aria-pressed=true]')].map(({ dataset }) => dataset.metric);
  const columns = () => [...root.querySelectorAll('.promotion-card .promotion-breakdowns table')].map((table) => table.rows[0].cells[1].textContent);
  expect(chart().config.type).toBe('line');
  expect(lines()).toEqual([['Clicks', [4, 5]]]);
  expect(pressed()).toEqual(['clicks']);
  expect(columns()).toEqual(['Clicks', 'Clicks', 'Clicks']);
  // Only the day on which impressions were counted: 5 of 30.
  expect(root.querySelector('.promotion-card .promotion-rate strong').textContent).toBe('16.7%');
  expect(root.querySelector('.promotion-card').textContent).not.toContain('Requests');
  root.querySelector('[data-metric=impressions]').click();
  expect(pressed()).toEqual(['impressions']);
  expect(columns()).toEqual(['Impressions', 'Impressions', 'Impressions']);
  expect(root.querySelector('.promotion-card .promotion-chart-caption').textContent).toBe('Impressions per day · UTC');
  const first = chart();
  root.refreshButton.click();
  await vi.waitFor(() => expect(chart()).not.toBe(first));
  expect(Chart.count()).toBe(2);
  expect(lines()).toEqual([['Impressions', [null, 30]]]);
  root.querySelector('[data-metric=clicks]').click();
  expect(pressed()).toEqual(['clicks']);
  // The click rate is a choice of its own, in percent, and only of days on which impressions were counted.
  root.querySelector('[data-metric=rate]').click();
  expect(pressed()).toEqual(['rate']);
  // A chart that is there is updated, not created again.
  expect(chart().data.datasets.map(({ label, data }) => [label, data])).toEqual([['Click rate', [null, 16.67]]]);
  expect(root.querySelector('.promotion-card .promotion-chart-caption').textContent).toBe('Click rate per day · UTC');
  expect(columns()).toEqual(['Click rate', 'Click rate', 'Click rate']);
  // The rate of each source, the highest first, from its clicks since impressions are counted.
  const sources = [...root.querySelector('.promotion-card .promotion-breakdowns table').tBodies[0].rows].map((row) => row.cells[1].textContent);
  expect(sources).toEqual(['42.9%', '14.3%', '14.3%', '14.3%']);
  const { options } = chart();
  expect(options.scales.y.ticks.callback(2.5)).toBe('2.5%');
  expect(options.plugins.tooltip.callbacks.label({ dataset: { label: 'Click rate' }, raw: 16.67 })).toBe('Click rate: 16.67%');
  root.querySelector('[data-metric=clicks]').click();
  lifecycle.abort();
  expect(Chart.count()).toBe(0);
});

it('shows the shared list requests once, outside the promotion cards', async () => {
  const shared = () => root.querySelector('.promotion-requests');
  expect(shared().closest('.promotion-card')).toBeNull();
  expect(shared().querySelector('strong').textContent).toBe('450');
  expect(shared().textContent).toContain('500 all time');
  expect(Chart.getChart(shared().querySelector('canvas')).config.data.datasets.map(({ label }) => label)).toEqual(['Requests']);
  requestCounts = null;
  root.refreshButton.click();
  await vi.waitFor(() => expect(shared().textContent).toContain('Request counts could not be loaded.'));
  expect(root.querySelectorAll('.promotion-card')).toHaveLength(1);
});

it('explains a click rate that leaves out clicks from before impressions were counted', async () => {
  const rate = () => root.querySelector('.promotion-rate');
  const show = async (daily, expected) => {
    const analytics = { total: {}, recent: { impressions: 21, clicks: 646 }, daily };
    const replies = { '/api/admin/promotions/requests': requests, '/api/admin/promotions': [{ ...promotion, analytics }] };
    fetch.mockImplementation(async (url) => ({ ok: true, json: async () => replies[url] || [] }));
    root.refreshButton.click();
    await vi.waitFor(() => expect(rate().querySelector('strong').textContent).toBe(expected));
  };
  await show(
    [
      { day: '2026-12-23', impressions: null, clicks: 645 },
      { day: '2026-12-24', impressions: 21, clicks: 1 },
    ],
    '4.76%',
  );
  expect(rate().querySelector('small').textContent).toMatch(/^since .*24/);
  expect(clickRate({ daily: [{ impressions: 2, clicks: 3 }] })).toBeNull();
});

it('shows recent counts, and lifetime counts only when different, including an inactive period', async () => {
  vi.useFakeTimers();
  const clicks = () => root.querySelector('[data-metric=clicks]');
  expect(clicks().querySelector('strong').textContent).toBe('9');
  expect(clicks().querySelector('small')).toBeNull();
  for (const recent of [4, 0]) {
    fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [{ ...promotion, analytics: { ...promotion.analytics, recent: { impressions: 0, clicks: recent } } }],
    });
    root.refreshButton.click();
    await vi.waitFor(() => expect(clicks().querySelector('strong').textContent).toBe(String(recent)));
    expect(clicks().querySelector('small').textContent).toBe('9 all time');
    // Without data the chart stays, so the card keeps its layout.
    expect(root.querySelectorAll('.promotion-card canvas')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(root.refreshButton.dataset.state).toBe('success');
    await vi.advanceTimersByTimeAsync(5000);
  }
});

it('starts with a summary and readable source labels, and cancels edits without a request', () => {
  expect(root.querySelector('.promotion-fields').hidden).toBe(true);
  expect(root.textContent).toContain('A useful app');
  expect(root.textContent).toContain('Android app');
  expect(root.textContent).toContain('Website');
  expect(root.textContent).toContain('iOS app');
  expect(root.textContent).toContain('https://other.example');
  click('Edit Example');
  expect(root.querySelector('.promotion-fields').hidden).toBe(false);
  expect(root.querySelectorAll('.promotion-fields .custom-input')).toHaveLength(4);
  const input = root.querySelector('input[name=label]');
  expect(document.activeElement).toBe(input);
  input.value = 'Changed';
  input.dispatchEvent(new Event('input'));
  click('Cancel');
  expect(root.querySelector('.promotion-card h3').textContent).toBe('Example');
  expect(root.querySelector('.promotion-fields').hidden).toBe(true);
  expect(writes()).toHaveLength(0);
});

it('keeps failed edits open and closes the editor only after a successful save', async () => {
  click('Edit Example');
  const input = root.querySelector('input[name=label]');
  input.value = 'Changed';
  input.dispatchEvent(new Event('input'));
  failSave = true;
  click('Save changes');
  await vi.waitFor(() => expect(root.textContent).toContain('Save failed'));
  expect(root.querySelector('.promotion-fields').hidden).toBe(false);
  expect(root.querySelector('input[name=label]').value).toBe('Changed');
  expect(document.activeElement).toBe(root.querySelector('input[name=label]'));
  failSave = false;
  click('Save changes');
  await vi.waitFor(() => expect(root.textContent).toContain('Promotion saved.'));
  expect(root.querySelector('.promotion-fields').hidden).toBe(true);
  expect(document.activeElement).toBe(root.querySelector('.promotion-edit'));
  expect(JSON.parse(writes().at(-1)[1].body).promotion.label).toBe('Changed');
});

it('requires confirmation before archiving, preserves failed status, and restores archived cards', async () => {
  confirm.mockResolvedValueOnce(false);
  click('Archive Example');
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(writes()).toHaveLength(0);
  failSave = true;
  confirm.mockResolvedValue(true);
  click('Archive Example');
  await vi.waitFor(() => expect(root.textContent).toContain('Save failed'));
  expect(root.querySelector('.promotion-state').textContent).toBe('Active');
  expect(root.refreshButton.disabled).toBe(false);
  failSave = false;
  click('Archive Example');
  await vi.waitFor(() => expect(root.textContent).toContain('Promotion archived.'));
  expect(root.querySelector('.promotion-archive .promotion-state').textContent).toBe('Archived');
  expect(root.querySelector('.promotion-archive').open).toBe(true);
  expect(root.refreshButton.disabled).toBe(false);
  expect(document.activeElement.textContent).toBe('Restore');
  expect(root.textContent).toContain('0 / 3 slots');
  click('Restore');
  await vi.waitFor(() => expect(root.textContent).toContain('Promotion restored.'));
  expect(root.querySelector('.promotion-state').textContent).toBe('Active');
  expect(root.refreshButton.disabled).toBe(false);
});

it('keeps edits open when a successful response does not contain the saved promotion', async () => {
  click('Edit Example');
  const input = root.querySelector('input[name=label]');
  input.value = 'Changed';
  input.dispatchEvent(new Event('input'));
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
  click('Save changes');
  await vi.waitFor(() => expect(root.textContent).toContain('Unexpected server response'));
  expect(root.querySelector('.promotion-fields').hidden).toBe(false);
  expect(root.querySelector('input[name=label]').value).toBe('Changed');
  expect(root.querySelector('.promotion-save').disabled).toBe(false);
});

it('shows pushed counts in place without closing an editor or losing its text', () => {
  const live = watchLive.mock.lastCall[0];
  expect(live.isActive()).toBe(true);
  click('Edit Example');
  const input = root.querySelector('input[name=label]');
  input.value = 'Unsaved title';
  input.dispatchEvent(new Event('input'));
  input.focus();
  const chart = Chart.getChart(root.querySelector('.promotion-card canvas'));
  const analytics = {
    ...promotion.analytics,
    total: { impressions: 31, clicks: 10 },
    recent: { impressions: 31, clicks: 10 },
    daily: [{ day: '2026-10-23', impressions: 31, clicks: 10 }],
  };
  live.onData({ requests: { ...requests, recent: { requests: 451 } }, promotions: [{ id: promotion.id, analytics }] });
  expect(root.querySelector('[data-metric=impressions] strong').textContent).toBe('31');
  expect(root.querySelector('.promotion-requests strong').textContent).toBe('451');
  expect(Chart.getChart(root.querySelector('.promotion-card canvas'))).toBe(chart);
  expect(chart.data.datasets.map(({ data }) => data)).toEqual([[10]]);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('Unsaved title');
  click('Cancel');
  expect(root.querySelector('[data-metric=impressions] strong').textContent).toBe('31');
  expect(root.querySelector('.promotion-card h3').textContent).toBe('Example');
});

it('opens new drafts for editing and removes cancelled drafts without a request', () => {
  click('Add promotion');
  expect(root.querySelectorAll('.promotion-fields')[1].hidden).toBe(false);
  expect(root.textContent).toContain('2 / 3 slots · 1 unsaved');
  const draft = root.querySelectorAll('.promotion-card')[1];
  expect(document.activeElement).toBe(draft.querySelector('input'));
  [...draft.querySelectorAll('button')].find((button) => button.textContent === 'Cancel').click();
  expect(root.querySelectorAll('.promotion-card')).toHaveLength(1);
  expect(document.activeElement.textContent).toBe('Add promotion');
  expect(writes()).toHaveLength(0);
});

it('preserves another card’s unsaved edits when archiving and enforces the slot limit on restore', async () => {
  click('Add promotion');
  const input = root.querySelectorAll('.promotion-card')[1].querySelector('input[name=label]');
  input.value = 'Unsaved title';
  input.dispatchEvent(new Event('input'));
  confirm.mockResolvedValue(true);
  click('Archive Example');
  await vi.waitFor(() => expect(root.textContent).toContain('Promotion archived.'));
  expect(root.querySelector('input[name=label]').value).toBe('Unsaved title');
  expect(root.querySelector('.promotion-fields').hidden).toBe(false);
  click('Add promotion');
  click('Add promotion');
  const restore = [...root.querySelectorAll('button')].find((button) => button.textContent === 'Restore');
  expect(restore.disabled).toBe(true);
  restore.click();
  expect(writes()).toHaveLength(1);
  click('Cancel');
  expect([...root.querySelectorAll('button')].find((button) => button.textContent === 'Restore').disabled).toBe(false);
});

it('previews only credential-free HTTP(S) URLs and clears invalid or empty previews', () => {
  click('Edit Example');
  const preview = root.querySelector('img');
  const icon = root.querySelector('input[name=icon]');
  for (const invalid of ['', 'invalid', '/relative.png', 'javascript:alert(1)', 'data:image/svg+xml,<svg/>', 'https://user:pass@example.com/a.png']) {
    icon.value = 'https://example.com/a.png?size=40&theme=dark';
    icon.dispatchEvent(new Event('change'));
    expect(preview.getAttribute('src')).toBe(icon.value);
    expect(icon.validationMessage).toBe('');
    icon.value = invalid;
    icon.dispatchEvent(new Event('change'));
    expect(preview.hasAttribute('src')).toBe(false);
    expect(preview.style.visibility).toBe('hidden');
    if (invalid) expect(icon.validationMessage).toContain('HTTP or HTTPS');
    icon.value = 'https://example.com/corrected.png';
    icon.dispatchEvent(new Event('input'));
    expect(icon.validationMessage).toBe('');
  }
});

it('refreshes only on click, keeps content still, and preserves expanded analytics', async () => {
  click('More analytics');
  const card = root.querySelector('.promotion-card');
  let finish;
  fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  window.dispatchEvent(new Event('focus'));
  document.dispatchEvent(new Event('visibilitychange'));
  expect(fetch).toHaveBeenCalledTimes(3);
  root.refreshButton.click();
  root.refreshButton.click();
  expect(fetch).toHaveBeenCalledTimes(6);
  expect(root.querySelector('.promotion-card')).toBe(card);
  expect(root.querySelector('.promotion-edit').disabled).toBe(true);
  expect(root.textContent).not.toContain('Loading promotions');
  finish({ ok: true, json: async () => [{ ...promotion, label: 'Updated' }] });
  await vi.waitFor(() => expect(root.refreshButton.dataset.state).toBe('success'));
  expect(root.querySelector('.promotion-card h3').textContent).toBe('Updated');
  expect(root.querySelector('.promotion-analytics-toggle').getAttribute('aria-expanded')).toBe('true');
});

it('disables refresh while editing and enables it after cancelling', async () => {
  click('Edit Example');
  const input = root.querySelector('input[name=label]');
  input.value = 'Unsaved draft';
  input.dispatchEvent(new Event('input'));
  expect(root.refreshButton.disabled).toBe(true);
  root.refreshButton.click();
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(input.value).toBe('Unsaved draft');
  click('Cancel');
  expect(root.refreshButton.disabled).toBe(false);
  root.refreshButton.click();
  expect(fetch).toHaveBeenCalledTimes(6);
});

it('does not refresh during archive confirmation', async () => {
  let answer;
  confirm.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  click('Archive Example');
  expect(root.refreshButton.disabled).toBe(true);
  root.refreshButton.click();
  expect(fetch).toHaveBeenCalledTimes(3);
  answer(true);
  await vi.waitFor(() => expect(root.querySelector('.promotion-archive .promotion-card')).not.toBeNull());
  expect(root.querySelector('.promotion-toolbar').textContent).toContain('0 / 3 slots');
  expect(root.refreshButton.disabled).toBe(false);
});
