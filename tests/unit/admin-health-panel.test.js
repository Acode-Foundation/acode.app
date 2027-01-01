// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import * as ui from '../../client/components/ui';
import { emptyState } from '../../client/components/ui/empty';
import * as formatNumber from '../../client/lib/formatNumber';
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

const DAY = 86400000;
const GB = 1e9;
const TIME = Date.parse('2026-12-25T10:00:30Z');
const checks = () => [
  { id: 'database', name: 'Main database', status: 'good', text: 'Answers, in WAL mode with full sync' },
  { id: 'disk', name: 'Disk space', status: 'warning', text: '14% free' },
  { id: 'memory', name: 'Memory', status: 'good', text: '25% used' },
  { id: 'load', name: 'Load', status: 'good', text: '0.75 on 4 cores, average of 5 minutes' },
  { id: 'server-errors', name: 'Server errors', status: 'bad', text: '30 of 300 requests, last 24 hours' },
  { id: 'cron', name: 'Cron jobs', status: 'bad', text: 'Last run failed: <b>clean-db</b>' },
];
const answer = () => ({
  status: { status: 'bad', total: 6, good: 3, warning: 1, bad: 2 },
  checks: checks(),
  server: {
    platform: 'linux',
    release: '6.8.0',
    arch: 'x64',
    cpu: 'Fast CPU',
    cores: 4,
    load: [0.5, 0.75, 1],
    memory: { total: 8 * GB, free: 6 * GB, used: 2 * GB },
    uptime: 3 * DAY,
    timeZone: 'UTC',
    utcOffset: 0,
    time: TIME,
    workers: 4,
  },
  app: { node: 'v24.11.0', environment: 'production', version: '1.2.3' },
  workers: [
    { number: 0, pid: 4300, current: false, uptime: 7200000, memory: 200e6, heapUsed: 80e6, openRequests: 0, longestPause: 1.5, seen: TIME },
    { number: 1, pid: 4321, current: true, uptime: 60000, memory: 150e6, heapUsed: 60e6, openRequests: 3, longestPause: 250, seen: TIME },
  ],
  databases: {
    main: { size: 160e6, wal: 4e6, journal: 'wal', synchronous: true, schema: 57, pageSize: 4096, pages: 39000, freePages: 250 },
    traffic: { size: 30e6, wal: 0, journal: 'wal' },
    logs: { size: 12e6, wal: 1e6, journal: 'delete' },
  },
  disk: { total: 100 * GB, free: 14 * GB, used: 81 * GB },
  requests: { total: 300, serverErrors: 30, refused: 12 },
  uptime: { since: Date.now() - 10 * DAY, share: 0.99999, down: 120000, count: 1, outages: [{ start: Date.now() - DAY, duration: 120000 }] },
});

let items;
let root;
let showError;
let response;
let skeleton;

const Card = ({ title, value, text, note, tone, tab }) => {
  const card = document.createElement('div');
  card.textContent = `${title}: ${text ?? value} – ${note}`;
  if (tone) card.dataset.tone = tone;
  if (tab) card.dataset.tab = tab;
  return card;
};

async function open() {
  items = {};
  showError = vi.fn();
  let load;
  root = document.createElement('div');
  const board = {
    root,
    showError,
    update: (list) => {
      items = Object.fromEntries(list.map((item) => [item.id, item.node || item.chart]));
    },
  };
  const createBoard = (options) => {
    skeleton = options.skeleton;
    return board;
  };
  const shared = {
    'components/refreshButton': ({ onRefresh }) => {
      load = onRefresh;
      return { button: document.createElement('button'), run: () => {} };
    },
    'components/ui': ui,
    'components/ui/board': Object.assign(createBoard, { default: createBoard, barList: () => document.createElement('ul') }),
    'components/ui/card': Card,
    'components/ui/charts': { dailyCountConfig: (rows) => rows },
    'components/ui/empty': { emptyState },
    'components/ui/skeleton': { BOARDS: { health: 'the shape of the tab' } },
    './trafficFormat': { formatBytes, formatDuration },
  };
  const { default: Health } = compile('client/pages/admin/health.js', { ...shared, './health.scss': {} }, { fetch: async () => response });
  Health({ signal: new AbortController().signal });
  return load();
}

const facts = (panel) => Object.fromEntries([...panel.querySelectorAll('dl > div')].map((fact) => [fact.querySelector('dt').textContent, fact]));
const factOf = (panel, name) => facts(panel)[name].querySelector('dd').textContent;
const noteOf = (panel, name) => facts(panel)[name].querySelector('.facts-note')?.textContent;

it('says at the top whether the server is well, with the tone of each check', async () => {
  response = { ok: true, json: async () => answer() };
  expect(await open()).toBe(true);
  expect(skeleton).toBe('the shape of the tab');
  expect(Object.keys(items)).toEqual([
    'status',
    'uptime',
    'memory',
    'load',
    'disk',
    'errors',
    'checks',
    'usage',
    'server',
    'databases',
    'downtime',
    // Last, in a row of its own.
    'workers',
  ]);
  expect(items.status.textContent).toBe('Server status: Needs attention – 3 of 6 checks pass, now');
  expect(items.uptime.textContent).toBe('Server uptime: 99.99% – Down 1 time, 2 min in 10 days');
  expect(items.memory.textContent).toBe('Memory used: 25% – 2 GB of 8 GB, whole server, now');
  expect(items.load.textContent).toBe('Server load: 0.75 – Average of 5 minutes, on 4 cores');
  expect(items.disk.textContent).toBe('Free disk space: 14 GB – Of 100 GB, whole server');
  expect(items.errors.textContent).toBe('Server errors: 30 – Of 300 requests in 24 hours');
  expect(['status', 'uptime', 'memory', 'load', 'disk', 'errors'].map((id) => items[id].dataset.tone)).toEqual([
    'bad',
    undefined,
    undefined,
    undefined,
    'warning',
    'bad',
  ]);
  expect(items.errors.dataset.tab).toBe('traffic');
});

it('lists every check with its state, problems first, and shows their texts as text', async () => {
  response = { ok: true, json: async () => answer() };
  await open();
  const rows = [...items.checks.querySelectorAll('.health-checks > li')];
  expect(rows.map((row) => row.querySelector('strong').textContent)).toEqual([
    'Server errors',
    'Cron jobs',
    'Disk space',
    'Main database',
    'Memory',
    'Load',
  ]);
  expect(rows.map((row) => row.dataset.tone)).toEqual(['bad', 'bad', 'warning', 'good', 'good', 'good']);
  expect(rows.map((row) => row.querySelector('.icon').getAttribute('aria-label')).slice(1, 4)).toEqual(['Problem', 'Warning', 'Good']);
  expect(rows[0].querySelector('.icon').className).toBe('icon report');
  expect(rows[1].querySelector('span').textContent).toBe('Last run failed: <b>clean-db</b>');
  expect(items.checks.querySelector('b')).toBeNull();
  expect(items.checks.querySelector('.panel-heading p').textContent).toBe('3 checks of 6 need a look, now');
  expect(items.checks.querySelector('button')).toBeNull();
});

it('shows how full the memory and the disk are', async () => {
  response = { ok: true, json: async () => answer() };
  await open();
  const [memory, disk] = items.usage.querySelectorAll('[role=meter]');
  expect([
    memory.getAttribute('aria-label'),
    memory.getAttribute('aria-valuenow'),
    memory.getAttribute('aria-valuetext'),
    memory.dataset.tone,
  ]).toEqual(['Memory used', '25', '2 GB of 8 GB', undefined]);
  expect([disk.getAttribute('aria-valuenow'), disk.getAttribute('aria-valuetext'), disk.dataset.tone]).toEqual(['81', '81 GB of 100 GB', 'warning']);
  expect(noteOf(items.usage, 'Disk space used')).toBe('14 GB free');
});

it('describes the server and the databases', async () => {
  response = { ok: true, json: async () => answer() };
  await open();
  const { server, databases } = items;
  expect(factOf(server, 'System')).toBe('linux 6.8.0');
  expect([factOf(server, 'Processor'), noteOf(server, 'Processor')]).toEqual(['Fast CPU', '4 cores']);
  expect(factOf(server, 'Load average')).toBe('0.50 · 0.75 · 1.00');
  expect(factOf(server, 'Running for')).toBe('3 d 0 h');
  expect(factOf(server, 'Workers running')).toBe('4');
  expect(factOf(server, 'Time zone')).toBe('UTC');
  expect(factOf(server, 'Time of the server')).toBe(new Date(TIME).toLocaleString(undefined, { timeZone: 'UTC' }));

  expect([factOf(server, 'Node.js'), factOf(server, 'Environment'), factOf(server, 'Version of the app')]).toEqual([
    'v24.11.0',
    'production',
    '1.2.3',
  ]);

  expect([factOf(databases, 'Database size'), noteOf(databases, 'Database size')]).toEqual(['160 MB', 'WAL mode, 4 MB more in its log']);
  expect([factOf(databases, 'Traffic history size'), noteOf(databases, 'Traffic history size')]).toEqual(['30 MB', 'WAL mode']);
  expect(facts(databases)['Log size'].dataset.tone).toBe('warning');
  expect(factOf(databases, 'Database version')).toBe('57');
  expect(factOf(databases, 'Database sync')).toBe('Full');
  expect(factOf(databases, 'Free space in the database')).toBe('1 MB');
  expect(items.downtime.textContent).toContain('2 min');
  expect(root.help.join(' ')).toContain('those of all of them are shown');
  expect(`${root.help.join(' ')} ${root.textContent}`).not.toMatch(/this worker/i);
  // One fact per line, and the workers a row each.
  expect(server.querySelector('dl').className).toBe('facts facts--rows');
  expect(items.workers.querySelector('ul').className).toBe('health-workers');
});

it('keeps its cards and panels when the traffic history, the disk and a database are unknown', async () => {
  const data = answer();
  Object.assign(data, { disk: null, requests: null, uptime: null });
  data.server.workers = null;
  data.workers = null;
  data.databases.main = { size: null, wal: 0, journal: null, synchronous: null, schema: null, pageSize: null, pages: null, freePages: null };
  data.checks[1] = { id: 'disk', name: 'Disk space', status: 'warning', text: 'Could not be measured' };
  response = { ok: true, json: async () => data };
  expect(await open()).toBe(true);
  expect(items.uptime.textContent).toBe('Server uptime: — – Traffic history unavailable');
  expect(items.errors.textContent).toBe('Server errors: — – Traffic history unavailable');
  expect(items.errors.dataset.tone).toBeUndefined();
  expect(items.disk.textContent).toBe('Free disk space: — – Size of the disk unknown');
  expect(items.downtime).toBeUndefined();
  expect(factOf(items.usage, 'Disk space used')).toBe('Unknown');
  expect(factOf(items.server, 'Workers running')).toBe('Unknown');
  expect(items.workers.querySelector('.empty-state, [class*=empty]').textContent).toContain('Workers unknown');
  expect(['Database size', 'Database version', 'Database sync', 'Free space in the database'].map((name) => factOf(items.databases, name))).toEqual([
    'Unknown',
    'Unknown',
    'Unknown',
    'Unknown',
  ]);
});

it('shows an error if nothing loads', async () => {
  response = { ok: false, status: 500 };
  expect(await open()).toBe(false);
  expect(showError).toHaveBeenCalledOnce();
});

/** What each worker shows: its name with the lines below it, and its two bars by name. */
const workerRows = () =>
  [...items.workers.querySelectorAll('.health-workers > li')].map((row) => ({
    name: [...row.querySelector('.health-worker-name').children].map((line) => line.textContent),
    ...Object.fromEntries([...row.querySelectorAll('.health-worker-bar')].map((bar) => [bar.querySelector('span').textContent, bar])),
  }));
const shownOf = (bar) => bar.querySelector('strong').textContent;
const filled = (bar) => Number(bar.querySelector('[role=meter]').getAttribute('aria-valuenow'));

it('shows every worker with its own numbers, and marks the one that answered', async () => {
  response = { ok: true, json: async () => answer() };
  await open();
  const rows = workerRows();
  expect(items.workers.querySelector('.panel-heading p').textContent).toBe('2 workers running, each with its own numbers of the last seconds');
  // Short: the id of the process, how long it runs and its open requests. The hint has the words, and a dot marks the one that answered.
  expect(rows.map((row) => row.name)).toEqual([
    ['#4300', '2 h 0 min · 0 open'],
    ['#4321', '1 min · 3 open'],
  ]);
  const names = [...items.workers.querySelectorAll('.health-worker-name')];
  expect(names.map((name) => name.title)).toEqual([
    'Worker 0, process 4300, running for 2 h 0 min, 0 open requests',
    'Worker 1, process 4321, answered this request, running for 1 min, 3 open requests',
  ]);
  expect(names.map((name) => name.dataset.current)).toEqual([undefined, 'true']);
  expect([shownOf(rows[0].Memory), shownOf(rows[1].Memory)]).toEqual(['200 MB', '150 MB']);
  // The heap is named before the memory, and is the darker start of its bar.
  expect(rows.map((row) => row.Memory.querySelector('small').textContent)).toEqual(['Heap 80 MB', 'Heap 60 MB']);
  expect(rows.map((row) => row.Memory.querySelector('.meter > .health-worker-part').style.width)).toEqual([
    '14.901161193847656%',
    '11.175870895385742%',
  ]);
  expect(rows[0].Memory.querySelector('[role=meter]').getAttribute('aria-valuetext')).toBe('200 MB, Heap 80 MB');
  expect(rows[0]['Longest pause'].querySelector('.health-worker-part, small')).toBeNull();
  expect([shownOf(rows[0]['Longest pause']), shownOf(rows[1]['Longest pause'])]).toEqual(['2 ms', '250 ms']);
  // The memory bars of all workers have one scale, 512 MB. The pause is a number without a bar.
  expect([filled(rows[0].Memory), filled(rows[1].Memory)]).toEqual([37, 28]);
  expect(rows.map((row) => [row['Longest pause'].querySelector('[role=meter]'), row['Longest pause'].className])).toEqual(
    Array(2).fill([null, 'health-worker-bar health-worker-number']),
  );
  // Only a pause that visitors notice stands out.
  expect([rows[0]['Longest pause'].dataset.tone, rows[1]['Longest pause'].dataset.tone]).toEqual([undefined, 'warning']);
  // Every number says what it measures.
  expect([...items.workers.querySelectorAll('.health-worker-bar')].every((bar) => bar.title)).toBe(true);
  expect(rows[0].Memory.querySelector('[role=meter]').getAttribute('aria-label')).toBe('Memory');
  expect(items.worker).toBeUndefined();
});

it('scales the memory bars to the worker that uses most, once one is above the usual', async () => {
  const data = answer();
  data.workers[0].memory = 2048 * 1024 ** 2;
  data.workers[1].memory = 512 * 1024 ** 2;
  response = { ok: true, json: async () => data };
  await open();
  const rows = workerRows();
  expect([filled(rows[0].Memory), filled(rows[1].Memory)]).toEqual([100, 25]);
});

it('shows a worker of a version before, which saved less, and a server without a cluster', async () => {
  const data = answer();
  data.workers = [
    { number: null, pid: null, current: false, uptime: null, memory: null, heapUsed: null, openRequests: null, longestPause: null, seen: TIME },
  ];
  response = { ok: true, json: async () => data };
  await open();
  const [row] = workerRows();
  expect(row.name).toEqual(['—']);
  expect([shownOf(row.Memory), shownOf(row['Longest pause'])]).toEqual(['—', '—']);
  expect(filled(row.Memory)).toBe(0);
  expect(row.Memory.querySelector('.health-worker-part, small')).toBeNull();
  // A server of another version, such as during a deploy, answers without some of them.
  data.workers = [{ number: 2, pid: 7, loopDelay: 3 }];
  expect(await open()).toBe(true);
  expect(workerRows()[0].name).toEqual(['#7']);
  expect(shownOf(workerRows()[0]['Longest pause'])).toBe('—');
  data.workers = [];
  await open();
  expect(items.workers.textContent).toContain('No worker has reported yet');
  expect(items.workers.querySelector('ul')).toBeNull();
});

it('colors the card of the server errors, which is also a link to the Traffic tab', () => {
  // With the real card: the one above only stands in for it.
  const { default: RealCard } = compile('client/components/ui/card.js', { 'lib/formatNumber': formatNumber });
  const card = RealCard({ title: 'Server errors', value: 30, icon: 'warning', note: 'Of 300 requests in 24 hours', tone: 'bad', tab: 'traffic' });
  expect([card.tagName, card.dataset.openTab, card.dataset.tone]).toEqual(['A', 'traffic', 'bad']);
  expect(RealCard({ title: 'Server errors', value: 0, tab: 'traffic' }).dataset.tone).toBeUndefined();
});
