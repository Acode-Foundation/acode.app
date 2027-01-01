// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import * as ui from '../../client/components/ui';
import { emptyState } from '../../client/components/ui/empty';
import { fromNow } from '../../client/lib/relativeTime';
import { formatBytes, formatDuration } from '../../client/pages/admin/trafficFormat';

const compile = (file, dependencies, globals = {}) => {
  const { code } = transformSync(fs.readFileSync(file, 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  });
  const module = { exports: {} };
  const require = (name) => {
    if (!(name in dependencies)) throw new Error(`Unexpected import ${name}`);
    return dependencies[name];
  };
  vm.runInNewContext(code, { module, exports: module.exports, require, tag, document, console: { error: vi.fn() }, Date, ...globals });
  return module.exports;
};

const HOUR = 3600000;
const DAY = 24 * HOUR;
const passed = (at, bytes = 5000000, seconds = 8) => ({ at, ok: true, bytes, seconds, error: null });
const failed = (at, error) => ({ at, ok: false, bytes: null, seconds: null, error });
const answer = (changes = {}) => {
  const now = Date.now();
  return {
    enabled: true,
    next: now + 5 * HOUR,
    running: null,
    last: passed(now - 3 * HOUR),
    lastSuccess: now - 3 * HOUR,
    restored: { bytes: 5000000, seconds: 8 },
    failures: 0,
    totals: { checks: 40, failed: 1, since: now - 40 * DAY },
    checks: [passed(now - 3 * HOUR), failed(now - 27 * HOUR, '<b>The backup is behind</b>')],
    daily: [
      { day: '2026-12-23', bytes: null, seconds: null },
      { day: '2026-12-24', bytes: 5000000, seconds: 8 },
    ],
    database: { bytes: 4000000, wal: 1200000 },
    ...changes,
  };
};

/** As `dailyCountConfig` of components/ui/charts.js, which draws counts. */
const dailyCountConfig = (rows, label) => ({
  type: 'line',
  data: { labels: rows.map(({ day }) => day), datasets: [{ label, data: rows.map(({ count }) => count), segment: {}, pointRadius: 0 }] },
  options: { scales: { y: { ticks: {} } }, plugins: { tooltip: { callbacks: {} } } },
  zoom: { size: rows.length, initial: 30, sum: String, days: rows.map(({ day }) => day) },
});

let items;
let showError;
let response;
let root;
let skeleton;
let requested;

async function open() {
  items = {};
  showError = vi.fn();
  let load;
  const board = {
    root: document.createElement('div'),
    showError,
    update: (list) => {
      items = Object.fromEntries(list.map((item) => [item.id, item.node || item.chart]));
    },
  };
  const createBoard = (options) => {
    skeleton = options.skeleton;
    return board;
  };
  const { default: Backups } = compile(
    'client/pages/admin/backups.js',
    {
      './backups.scss': {},
      'components/refreshButton': ({ onRefresh }) => {
        load = onRefresh;
        return { button: document.createElement('button'), run: () => {} };
      },
      'components/ui': ui,
      'components/ui/board': Object.assign(createBoard, { default: createBoard }),
      'components/ui/card': ({ title, value, text, note, tone, icon }) => {
        const card = document.createElement('div');
        card.textContent = `${title}: ${text ?? value} – ${note}`;
        if (tone) card.dataset.tone = tone;
        card.dataset.icon = icon;
        return card;
      },
      'components/ui/charts': { dailyCountConfig },
      'components/ui/empty': { emptyState },
      'components/ui/skeleton': { BOARDS: { backups: 'the shape of the tab' } },
      'lib/relativeTime': { fromNow },
      './trafficFormat': { formatBytes, formatDuration },
    },
    {
      fetch: async (url) => {
        requested = url;
        return response;
      },
    },
  );
  root = Backups({ signal: new AbortController().signal });
  return load();
}

const show = async (changes) => {
  response = { ok: true, json: async () => answer(changes) };
  await open();
};
const notices = () => [...root.querySelectorAll('.notice')];

it('shows a backup that is checked and current, without a notice', async () => {
  await show();
  expect(requested).toBe('/api/admin/insights/backups');
  expect(skeleton).toBe('the shape of the tab');
  expect(Object.keys(items)).toEqual([
    'status',
    'success',
    'size',
    'duration',
    'failures',
    'next',
    'bytes-daily',
    'seconds-daily',
    'layers',
    'checks',
  ]);
  expect(items.status.textContent).toBe('Last backup check: Passed – Checked 3 hours ago');
  expect(items.status.dataset.tone).toBe('good');
  expect(items.success.textContent).toContain('Last passed backup check: 3 hours ago – ');
  expect(items.size.textContent).toBe('Restored copy size: 5 MB – Live database 5.2 MB now');
  expect(items.duration.textContent).toBe('Restore time: 8 s – To restore and verify, last passed check');
  expect(items.failures.textContent).toBe('Failed backup checks in a row: 0 – 1 of 40 checks in 90 days');
  expect(items.failures.dataset.tone).toBeUndefined();
  expect(items.next.textContent).toContain('Next backup check: in 5 hours – ');
  expect(notices()).toHaveLength(0);
  expect(root.querySelector('.backup-notices').hidden).toBe(true);
  expect(root.refreshButton).toBeInstanceOf(HTMLElement);
  expect(root.help.join(' ')).toMatch(/waits a minute.*Litestream.*cannot see/);
});

it('warns when the last check failed, with its reason as text', async () => {
  const now = Date.now();
  await show({ last: failed(now - HOUR, '<b>The backup is behind</b>'), lastSuccess: now - 25 * HOUR, failures: 1 });
  expect(items.status.textContent).toBe('Last backup check: Failed – Checked an hour ago');
  expect([items.status.dataset.tone, items.failures.dataset.tone]).toEqual(['bad', 'bad']);
  const [notice] = notices();
  expect(notice.textContent).toBe('The last backup check failed: <b>The backup is behind</b>');
  expect(notice.dataset.tone).toBe('bad');
  expect(root.querySelector('.backup-notices').hidden).toBe(false);
  expect(root.querySelector('b')).toBeNull();
  expect(items.checks.querySelector('b')).toBeNull();
  expect(items.checks.textContent).toContain('<b>The backup is behind</b>');
});

it('warns when the backup is not checked on this server, but keeps its cards and panels', async () => {
  await show({
    enabled: false,
    next: null,
    last: null,
    lastSuccess: null,
    restored: null,
    totals: { checks: 0, failed: 0, since: null },
    checks: [],
    daily: [{ day: '2026-12-24', bytes: null, seconds: null }],
    database: { bytes: null, wal: null },
  });
  expect(notices().map((notice) => [notice.dataset.tone, notice.textContent])).toEqual([
    ['warning', 'The backup is not checked on this server. The daily test only runs where BACKUP_CHECK is on, see docs/backups.md.'],
  ]);
  expect(items.status.textContent).toBe('Last backup check: Off – Checks are off on this server');
  expect(items.status.dataset.tone).toBe('warning');
  expect(items.success.textContent).toBe('Last passed backup check: Never – No restore was proven yet');
  expect(items.size.textContent).toBe('Restored copy size: — – Live database not found');
  expect(items.next.textContent).toBe('Next backup check: Not planned – Checks are off on this server');
  expect(items.checks.querySelector('.empty-state').textContent).toContain('No checks yet');
  expect(Object.keys(items)).toHaveLength(10);
});

it('warns when the last check that passed is too long ago, or none has run', async () => {
  const now = Date.now();
  await show({ last: passed(now - 40 * HOUR), lastSuccess: now - 40 * HOUR });
  expect(items.status.textContent).toBe('Last backup check: Overdue – Checked 2 days ago');
  expect(items.status.dataset.tone).toBe('warning');

  await show({ last: null, lastSuccess: null, restored: null, checks: [], running: now - 30000 });
  expect(items.status.textContent).toBe('Last backup check: Running – No check has finished yet');
  expect(items.status.dataset.tone).toBe('warning');

  await show({ running: now - 30000 });
  expect(items.status.textContent).toBe('Last backup check: Passed – Running again now');
});

it('draws the size and the time per day as measures, which are not added up', async () => {
  await show();
  expect(items['bytes-daily']).toMatchObject({ title: 'Restored copy size per day', text: 'Last 30 days, only days with a passed check' });
  const size = items['bytes-daily'].config();
  const [dataset] = size.data.datasets;
  expect(dataset.data).toEqual([null, 5000000]);
  expect(dataset).toMatchObject({ spanGaps: true });
  expect(dataset.segment).toBeUndefined();
  expect(size.zoom).toEqual({ size: 2, initial: 30, days: ['2026-12-23', '2026-12-24'] });
  expect(size.options.scales.y.ticks.callback(5000000)).toBe('5 MB');
  expect(size.options.plugins.tooltip.callbacks.label({ raw: 5000000 })).toBe('Restored copy size per day: 5 MB');
  expect(size.options.plugins.tooltip.filter({ raw: null })).toBe(false);
  const time = items['seconds-daily'].config();
  expect(time.data.datasets[0].data).toEqual([null, 8]);
  expect(time.options.scales.y.ticks.callback(90)).toBe('1 min');
});

it('lists the checks with their result, and says what is backed up', async () => {
  await show();
  const rows = [...items.checks.querySelectorAll('dl > div')];
  expect(rows).toHaveLength(2);
  expect(rows.map((row) => row.querySelector('.ui-badge').dataset.tone)).toEqual(['good', 'bad']);
  expect(rows[0].textContent).toContain('5 MB restored in 8 s');
  expect(items.checks.querySelector('.panel-note').textContent).toBe('The latest 2 of 40 checks');
  expect(items.layers.textContent).toMatch(/Whole server.*droplet.*Database.*Litestream to a private bucket.*Traffic history and logs/);
  // Read only.
  expect(root.querySelector('button, input, form')).toBeNull();
});

it('shows an error if nothing loads', async () => {
  response = { ok: false, status: 500 };
  expect(await open()).toBe(false);
  expect(showError).toHaveBeenCalledExactlyOnceWith('Failed to load backups. Refresh to try again.');
});
