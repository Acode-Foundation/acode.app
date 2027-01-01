// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import * as ui from '../../client/components/ui';
import { emptyState } from '../../client/components/ui/empty';
import { fromNow } from '../../client/lib/relativeTime';
import { formatDuration } from '../../client/pages/admin/trafficFormat';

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

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const NOW = Date.now();
const none = { runs: 0, failed: 0, interrupted: 0 };
const ran = (job, ago, more = {}) => ({
  job,
  at: NOW - ago,
  started: NOW - ago,
  finished: NOW - ago + 2000,
  duration: 2000,
  status: 'ok',
  error: null,
  repeated: false,
  ...more,
});
const answer = () => {
  const failed = ran('daily', 9 * HOUR, { status: 'failed', error: '<b>Google said no</b>', duration: 120000 });
  const going = ran('store-sales', 2 * MINUTE, { status: 'running', finished: null, duration: null, repeated: true });
  const stopped = ran('old-job', 50 * HOUR, { status: 'interrupted', finished: null, duration: null });
  const fine = ran('razorpay-sync', MINUTE);
  const job = (name, more) => ({
    name,
    description: null,
    scheduled: true,
    cronTime: null,
    next: null,
    last: null,
    lastSuccess: null,
    counts: none,
    days: [],
    alerts: [],
    ...more,
  });
  return {
    now: NOW,
    timeZone: 'Asia/Kolkata',
    jobs: [
      job('daily', {
        description: 'Cleans up',
        cronTime: '0 1 * * *',
        next: NOW + 15 * HOUR,
        last: failed,
        lastSuccess: NOW - 33 * HOUR,
        counts: { runs: 30, failed: 2, interrupted: 1 },
        days: [
          { day: '2026-12-22', runs: 0, failed: 0, interrupted: 0 },
          { day: '2026-12-23', runs: 1, failed: 0, interrupted: 0 },
          { day: '2026-12-24', runs: 2, failed: 1, interrupted: 1 },
          { day: '2026-12-25', runs: 1, failed: 0, interrupted: 1 },
        ],
      }),
      job('razorpay-sync', {
        description: 'Checks orders',
        cronTime: '*/15 * * * *',
        next: NOW + 14 * MINUTE,
        last: fine,
        lastSuccess: NOW - MINUTE,
        counts: { runs: 2880, failed: 0, interrupted: 0 },
        alerts: [{ label: 'Razorpay sync', failures: 4 }],
      }),
      job('store-sales', { cronTime: '20 */3 * * *', next: NOW + HOUR, last: going, counts: { runs: 1, failed: 0, interrupted: 0 } }),
      job('new-job', { cronTime: '0 0 1 * *', next: NOW + 100 * HOUR }),
      job('old-job', { scheduled: false, last: stopped, counts: { runs: 1, failed: 0, interrupted: 1 } }),
    ],
    alerts: [
      { label: 'Razorpay sync', failures: 4, emailedAt: NOW - HOUR, job: 'razorpay-sync' },
      { label: '<i>Unknown</i>', failures: 1, emailedAt: null, job: null },
    ],
    runs: [fine, going, failed, stopped, ...Array.from({ length: 9 }, (_, index) => ran('razorpay-sync', (index + 2) * 15 * MINUTE))],
    problems: [failed, stopped],
    totals: { day: { runs: 110, failed: 1, interrupted: 0 }, month: { runs: 2912, failed: 2, interrupted: 2 } },
  };
};
const empty = () => ({
  now: NOW,
  timeZone: null,
  jobs: [],
  alerts: [],
  runs: [],
  problems: [],
  totals: { day: none, month: none },
});

let items;
let showError;
let response;
let root;
let panels;

async function open() {
  items = {};
  showError = vi.fn();
  let load;
  const board = {
    root: document.createElement('div'),
    showError,
    update: (list) => {
      expect(new Set(list.map(({ id }) => id)).size).toBe(list.length);
      items = Object.fromEntries(list.map((item) => [item.id, item.node || item.chart]));
    },
  };
  const { default: Cron } = compile(
    'client/pages/admin/cron.js',
    {
      './cron.scss': {},
      'components/refreshButton': ({ onRefresh }) => {
        load = onRefresh;
        return { button: document.createElement('button'), run: () => {} };
      },
      'components/ui': ui,
      'components/ui/board': () => board,
      'components/ui/card': ({ title, value, text, note, tone, icon }) => {
        const card = document.createElement('div');
        card.textContent = `${title}: ${text ?? value} – ${note}`;
        card.dataset.icon = icon;
        if (tone) card.dataset.tone = tone;
        return card;
      },
      'components/ui/empty': { emptyState },
      'components/ui/skeleton': { BOARDS: {}, skeletonPanels: () => document.createElement('div') },
      'lib/relativeTime': { fromNow },
      './trafficFormat': { formatDuration },
    },
    { fetch: async () => response },
  );
  root = Cron({ signal: new AbortController().signal });
  const loaded = await load();
  panels = Object.fromEntries([...root.querySelectorAll('.cron-lists > .panel')].map((panel) => [panel.querySelector('h3').textContent, panel]));
  return loaded;
}

const job = (name) => [...panels['Cron jobs'].querySelectorAll('.cron-job')].find((row) => row.querySelector('strong').textContent === name);
const time = (row, name) =>
  [...row.querySelectorAll('.cron-job-times > div')].find((item) => item.querySelector('dt').textContent === name)?.querySelector('dd').textContent;
const badge = (node) => {
  const found = node.querySelector('.ui-badge');
  return [found.textContent, found.dataset.tone];
};

it('counts the jobs and runs, and marks what needs attention', async () => {
  response = { ok: true, json: async () => answer() };
  expect(await open()).toBe(true);
  expect(Object.keys(items)).toEqual(['failing', 'day', 'problems', 'next']);
  // The daily job, the one that reports its own failures and a failure that belongs to no job. The interrupted one is no
  // longer scheduled, so it would count for good.
  expect(items.failing.textContent).toBe('Cron jobs failing now: 3 – Of 4 scheduled jobs, by their last run');
  expect(items.day.textContent).toBe('Cron runs in 24 hours: 110 – 1 failed or interrupted');
  expect(items.problems.textContent).toBe('Cron runs with problems: 4 – Failed or interrupted, of 2,912 runs in 30 days');
  expect(items.next.textContent).toContain('Next cron run: in 14 minutes – razorpay-sync, ');
  expect(['failing', 'day', 'problems', 'next'].map((id) => items[id].dataset.tone)).toEqual(['bad', 'warning', 'warning', undefined]);
});

it('shows each job in a row with its schedule in words, its last and next run and what failed', async () => {
  response = { ok: true, json: async () => answer() };
  await open();
  expect(panels['Cron jobs'].querySelector('.panel-heading p').textContent).toContain('schedules in the time of Asia/Kolkata');
  const daily = job('daily');
  expect(badge(daily)).toEqual(['Failed', 'bad']);
  expect(daily.querySelector('.cron-job-about').textContent).toBe('Cleans up. Every day at 01:00');
  expect(time(daily, 'Last run')).toBe('9 hours ago, took 2 min');
  expect(time(daily, 'Next run')).toMatch(/^in 15 hours, /);
  expect(time(daily, 'Cron time')).toBe('0 1 * * *');
  expect(daily.querySelector('.notice').textContent).toBe('Last run: <b>Google said no</b>');
  expect(daily.querySelector('.notice b')).toBeNull();

  // Its runs end without an error, so only the failures in a row tell.
  const razorpay = job('razorpay-sync');
  expect(badge(razorpay)).toEqual(['Failing', 'bad']);
  expect(razorpay.querySelector('.cron-job-about').textContent).toBe('Checks orders. Every 15 minutes');
  expect(razorpay.querySelector('.notice').textContent).toBe('Razorpay sync failed 4 times in a row, which its runs do not show');

  const sales = job('store-sales');
  expect(badge(sales)).toEqual(['Running', 'info']);
  expect(time(sales, 'Last run')).toBe('Started 2 minutes ago');
  expect(sales.querySelector('.notice')).toBeNull();

  const fresh = job('new-job');
  expect(badge(fresh)).toEqual(['No runs', undefined]);
  expect([time(fresh, 'Last run'), fresh.querySelector('.cron-job-about').textContent]).toEqual(['Never', 'On day 1 of every month at 00:00']);

  const old = job('old-job');
  expect(badge(old)).toEqual(['Interrupted', 'warning']);
  expect(old.querySelector('.cron-job-about').textContent).toBe('No longer scheduled in this server');
  expect([time(old, 'Next run'), time(old, 'Cron time')]).toEqual(['—', undefined]);
  expect(time(old, 'Last run')).toContain('stopped before the end');

  // A failure that is counted under a name of no job is not lost.
  const [stray] = panels['Cron jobs'].querySelectorAll(':scope > .notice');
  expect(stray.textContent).toBe('<i>Unknown</i> failed once, which its runs do not show');
  expect(stray.querySelector('i')).toBeNull();
});

it('marks each of the last days by the worst of its runs', async () => {
  response = { ok: true, json: async () => answer() };
  await open();
  const days = job('daily').querySelector('.cron-days');
  expect([...days.children].map((day) => day.dataset.state)).toEqual(['none', 'ok', 'failed', 'interrupted']);
  expect(days.getAttribute('aria-label')).toBe('2 days with failed or interrupted runs in the last 4 days');
  expect(days.children[2].title).toMatch(/: 2 runs, 1 failed, 1 interrupted$/);
  expect(days.children[0].title).toMatch(/: no runs$/);
});

it('lists the runs with problems and the latest ones, with errors as text and the older ones folded', async () => {
  response = { ok: true, json: async () => answer() };
  await open();
  const problems = panels['Cron runs that failed or were interrupted'];
  const rows = [...problems.querySelectorAll('.cron-runs > li')];
  expect(rows.map((row) => badge(row))).toEqual([
    ['Failed', 'bad'],
    ['Interrupted', 'warning'],
  ]);
  expect(rows[0].querySelector('.cron-run-note').textContent).toBe('Took 2 min');
  expect(rows[0].querySelector('.cron-run-error').textContent).toBe('<b>Google said no</b>');
  expect(rows[0].querySelector('b')).toBeNull();
  expect(rows[1].querySelector('.cron-run-note').textContent).toBe('Stopped before the end');
  expect(problems.querySelector('details')).toBeNull();

  const latest = panels['Latest cron runs'];
  expect(latest.querySelectorAll(':scope > .cron-runs > li')).toHaveLength(10);
  expect(latest.querySelector('details summary').textContent).toBe('3 earlier runs');
  expect(latest.querySelectorAll('details li')).toHaveLength(3);
  const [first, second] = latest.querySelectorAll('.cron-runs > li');
  expect([first.querySelector('strong').textContent, first.querySelector('.cron-run-note').textContent]).toEqual(['razorpay-sync', 'Took 2 s']);
  expect(second.querySelector('.cron-run-note').textContent).toBe('For 2 min, second attempt');
});

it('keeps its cards and panels without any job or run', async () => {
  response = { ok: true, json: async () => empty() };
  expect(await open()).toBe(true);
  expect(items.failing.textContent).toBe('Cron jobs failing now: 0 – Of 0 scheduled jobs, by their last run');
  expect(items.day.textContent).toBe('Cron runs in 24 hours: 0 – None failed or interrupted');
  expect(items.next.textContent).toBe('Next cron run: — – No job is scheduled in this server');
  expect(['failing', 'day', 'problems'].map((id) => items[id].dataset.tone)).toEqual(['good', undefined, undefined]);
  expect(Object.keys(panels)).toEqual(['Cron jobs', 'Cron runs that failed or were interrupted', 'Latest cron runs']);
  expect(panels['Cron jobs'].textContent).toContain('No cron jobs');
  expect(panels['Cron runs that failed or were interrupted'].textContent).toContain('No run failed');
  expect(panels['Latest cron runs'].textContent).toContain('No runs yet');
  for (const panel of Object.values(panels)) expect(panel.querySelector('.panel-heading p').textContent.length).toBeGreaterThan(5);
});

it('only reads, explains the failures in a row, and shows an error instead of the placeholders if nothing loads', async () => {
  response = { ok: true, json: async () => answer() };
  await open();
  expect(root.refreshButton.tagName).toBe('BUTTON');
  expect(root.help.join(' ')).toMatch(/catch their own errors.+failures in a row/);
  expect(root.querySelectorAll('button, input, form, a')).toHaveLength(0);
  expect(showError).not.toHaveBeenCalled();

  response = { ok: false, status: 500 };
  expect(await open()).toBe(false);
  expect(showError).toHaveBeenCalledOnce();
  expect(root.querySelector('.cron-lists').childElementCount).toBe(0);
});

it('says a cron time in words, and leaves the ones that it does not know', async () => {
  const { describeSchedule } = compile('client/pages/admin/cron.js', new Proxy({}, { has: () => true, get: () => ({}) }));
  expect(
    ['* * * * *', '*/15 * * * *', '*/1 * * * *', '7-59/15 * * * *', '5 * * * *', '20 */3 * * *', '0 1 * * *', '40 4 * * *', '0 0 16 * *'].map(
      describeSchedule,
    ),
  ).toEqual([
    'Every minute',
    'Every 15 minutes',
    'Every minute',
    'Every 15 minutes, from minute 7 of the hour',
    'Every hour at minute 5',
    'Every 3 hours, at minute 20',
    'Every day at 01:00',
    'Every day at 04:40',
    'On day 16 of every month at 00:00',
  ]);
  for (const time of ['0 1 * * 1', '0 1 1 6 *', '0,30 * * * *', '0 1-5 * * *', '*/5 2 * * *', '0 0 */2 * *', '0 0 1 * * *', 'soon']) {
    expect(describeSchedule(time)).toBe(time);
  }
});

it('uses icons of the icon font', () => {
  const font = fs.readFileSync('client/res/icons/style.css', 'utf8');
  const source = fs.readFileSync('client/pages/admin/cron.js', 'utf8');
  const icons = [...source.matchAll(/icon[:=] ?\{?'(\w+)'/g), ...source.matchAll(/icon=\{\w+ \? '(\w+)' : '(\w+)'\}/g)].flatMap(
    ([, ...names]) => names,
  );
  expect(icons.length).toBeGreaterThan(4);
  for (const name of icons) expect([name, font.includes(`.icon.${name}:`)]).toEqual([name, true]);
});

it('reads the times by the clock of the server', async () => {
  const data = answer();
  // The clock here is an hour ahead of the one that planned the runs.
  data.now = NOW - HOUR;
  response = { ok: true, json: async () => data };
  await open();
  expect(items.next.textContent).toContain('Next cron run: in an hour – razorpay-sync, ');
});

it('has words for every cron time that the server uses', () => {
  const { describeSchedule } = compile('client/pages/admin/cron.js', new Proxy({}, { has: () => true, get: () => ({}) }));
  const source = fs.readFileSync('server/crons/index.js', 'utf8') + fs.readFileSync('server/lib/earningsRunWait.js', 'utf8');
  const times = [...source.matchAll(/'((?:[\d*/,-]+ ){4}[\d*/,-]+)'/g)].map(([, time]) => time);
  expect(times.length).toBeGreaterThanOrEqual(6);
  for (const time of times) expect([time, describeSchedule(time) !== time]).toEqual([time, true]);
});
