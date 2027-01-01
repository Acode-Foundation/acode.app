const path = require('node:path');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const { createCronInsights, ALERT_JOBS, DESCRIPTIONS } = require('../../server/lib/adminCron');

const NOW = Date.parse('2026-12-25T10:00:30Z');
const HOUR = 3600000;
const DAY = 24 * HOUR;
const ALIVE = 100;
const GONE = 200;
let db;
let scheduled;
let cron;

beforeEach(() => {
  db = new Database(':memory:');
  // As in server/entities/cronRun.js and cronAlert.js.
  db.exec(`
    CREATE TABLE cron_run (job TEXT NOT NULL, scheduled_at TEXT NOT NULL, pid INTEGER NOT NULL, started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      finished_at TIMESTAMP, error TEXT, PRIMARY KEY (job, scheduled_at)) WITHOUT ROWID;
    CREATE TABLE cron_alert (label TEXT PRIMARY KEY, failures INTEGER NOT NULL DEFAULT 0, emailed_at INTEGER NOT NULL DEFAULT 0);
  `);
  scheduled = [
    { name: 'daily', cronTime: '0 1 * * *', next: NOW + 15 * HOUR },
    { name: 'razorpay-sync', cronTime: '*/15 * * * *', next: NOW + 14 * 60000 },
  ];
  cron = createCronInsights(db, { jobs: () => scheduled, now: () => NOW, isRunning: (pid) => pid === ALIVE, ensureTables: () => {} });
});

afterEach(() => db.close());

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
/** A run that was planned `ago` ms before now. `seconds` is how long it took, or null if it has not ended. */
const run = (job, ago, { seconds = 2, error = null, pid = GONE } = {}) => {
  const at = NOW - ago;
  db.prepare('INSERT INTO cron_run VALUES (?, ?, ?, ?, ?, ?)').run(
    job,
    iso(at),
    pid,
    sqlTime(at),
    seconds === null ? null : sqlTime(at + seconds * 1000),
    error,
  );
  return Date.parse(iso(at));
};
const alert = (label, failures, emailedAt = 0) => db.prepare('INSERT INTO cron_alert VALUES (?, ?, ?)').run(label, failures, emailedAt);

it('lists the scheduled jobs with their last run, and those that only have history', () => {
  const failedAt = run('daily', 9 * HOUR, { seconds: 90, error: 'Google said no' });
  const okAt = run('daily', 33 * HOUR, { seconds: 61 });
  run('old-job', 40 * DAY);
  const { jobs, timeZone } = cron.summary();
  expect(jobs.map(({ name, scheduled: here }) => [name, here])).toEqual([
    ['daily', true],
    ['razorpay-sync', true],
    ['old-job', false],
  ]);
  const [daily, razorpay, old] = jobs;
  expect(daily).toMatchObject({
    description: DESCRIPTIONS.daily,
    cronTime: '0 1 * * *',
    next: NOW + 15 * HOUR,
    last: { job: 'daily', at: failedAt, started: failedAt, finished: failedAt + 90000, duration: 90000, status: 'failed', error: 'Google said no' },
    lastSuccess: okAt + 61000,
    counts: { runs: 2, failed: 1, interrupted: 0 },
  });
  expect(razorpay).toMatchObject({ last: null, lastSuccess: null, counts: { runs: 0, failed: 0, interrupted: 0 } });
  // Older than the 30 days that are counted, but still its last run.
  expect(old).toMatchObject({ description: null, cronTime: null, next: null, last: { status: 'ok' }, counts: { runs: 0 } });
  expect(typeof timeZone).toBe('string');
});

it('tells a run that is going from one whose process is gone', () => {
  run('razorpay-sync', 15 * 60000, { seconds: null, pid: ALIVE });
  run('daily', 9 * HOUR, { seconds: null, pid: GONE });
  const { jobs, totals } = cron.summary();
  expect(jobs[0].last).toMatchObject({ status: 'interrupted', finished: null, duration: null, error: null, repeated: false });
  expect(jobs[1].last).toMatchObject({ status: 'running', finished: null, duration: null });
  expect(jobs[0].counts).toEqual({ runs: 1, failed: 0, interrupted: 1 });
  expect(jobs[1].counts).toEqual({ runs: 1, failed: 0, interrupted: 0 });
  expect(totals.month).toEqual({ runs: 2, failed: 0, interrupted: 1 });
});

it('does not call a repeated run failed because of the attempt before', () => {
  run('daily', 9 * HOUR, { seconds: null, pid: ALIVE, error: 'Interrupted before' });
  expect(cron.summary().jobs[0].last).toMatchObject({ status: 'running', error: null, repeated: true });
  db.prepare('UPDATE cron_run SET pid = ?').run(GONE);
  expect(cron.summary().jobs[0].last).toMatchObject({ status: 'interrupted', error: null, repeated: true });
  // The end replaces the mark with the result.
  db.prepare('UPDATE cron_run SET finished_at = CURRENT_TIMESTAMP, error = NULL').run();
  expect(cron.summary().jobs[0].last).toMatchObject({ status: 'ok', error: null, repeated: false });
});

it('counts the runs of each job per day in UTC, for 30 days with today last', () => {
  // 10:00:30 now, so these are at 00:00:30 today and at 23:59:30 yesterday.
  run('razorpay-sync', 10 * HOUR);
  run('razorpay-sync', 10 * HOUR + 60000, { error: 'No' });
  run('daily', 10 * HOUR + 60000, { seconds: null });
  // The first day that counts starts 29 days before today.
  run('razorpay-sync', 29 * DAY + 10 * HOUR);
  run('razorpay-sync', 29 * DAY + 10 * HOUR + 60000, { error: 'Too old' });
  const { totals, jobs } = cron.summary();
  const [daily, sync] = jobs.map(({ days }) => days);
  expect(sync).toHaveLength(30);
  expect(sync[0]).toEqual({ day: '2026-11-26', runs: 1, failed: 0, interrupted: 0 });
  expect(sync.slice(-2)).toEqual([
    { day: '2026-12-24', runs: 1, failed: 1, interrupted: 0 },
    { day: '2026-12-25', runs: 1, failed: 0, interrupted: 0 },
  ]);
  expect(daily.at(-2)).toEqual({ day: '2026-12-24', runs: 1, failed: 0, interrupted: 1 });
  expect(totals).toEqual({ day: { runs: 3, failed: 1, interrupted: 1 }, month: { runs: 4, failed: 1, interrupted: 1 } });
  expect(jobs[1].counts).toEqual({ runs: 3, failed: 1, interrupted: 0 });
});

it('gives the latest runs that failed or were interrupted, also older ones, but none that is going', () => {
  run('razorpay-sync', HOUR);
  const failed = run('razorpay-sync', 40 * DAY, { error: 'No' });
  const stopped = run('daily', 2 * DAY, { seconds: null });
  run('daily', 60000, { seconds: null, pid: ALIVE });
  for (let index = 0; index < 30; index++) run('store-sales', 50 * DAY + index * HOUR, { error: 'Old' });
  const { problems } = cron.summary();
  expect(problems).toHaveLength(20);
  expect(problems.slice(0, 2).map(({ job, at, status }) => [job, at, status])).toEqual([
    ['daily', stopped, 'interrupted'],
    ['razorpay-sync', failed, 'failed'],
  ]);
});

it('counts only the last 24 hours as the last day', () => {
  run('razorpay-sync', 23 * HOUR, { error: 'No' });
  run('razorpay-sync', 25 * HOUR, { error: 'No' });
  run('daily', 25 * HOUR, { seconds: null });
  expect(cron.summary().totals.day).toEqual({ runs: 1, failed: 1, interrupted: 0 });
});

it('gives the latest 50 runs of all jobs, newest first', () => {
  for (let index = 0; index < 60; index++) run(index % 2 ? 'daily' : 'razorpay-sync', index * 60000);
  const { runs } = cron.summary();
  expect(runs).toHaveLength(50);
  expect(runs[0]).toMatchObject({ job: 'razorpay-sync', at: Date.parse(iso(NOW)), status: 'ok' });
  expect(runs.map(({ at }) => at)).toEqual(runs.map(({ at }) => at).sort((a, b) => b - a));
});

it('lists the jobs that fail in a row, with the job that reports them', () => {
  alert('Razorpay sync', 4, NOW - HOUR);
  alert('Download cleanup', 1);
  alert('Backup check', 0, NOW - DAY);
  alert('Something new', 2);
  const { alerts, jobs } = cron.summary();
  expect(alerts).toEqual([
    { label: 'Razorpay sync', failures: 4, emailedAt: NOW - HOUR, job: 'razorpay-sync' },
    { label: 'Something new', failures: 2, emailedAt: null, job: null },
    { label: 'Download cleanup', failures: 1, emailedAt: null, job: 'daily' },
  ]);
  expect(jobs[0].alerts).toEqual([{ label: 'Download cleanup', failures: 1 }]);
  expect(jobs[1].alerts).toEqual([{ label: 'Razorpay sync', failures: 4 }]);
});

it('sends errors without addresses, secrets and folders of the server', () => {
  const root = path.resolve(__dirname, '../..');
  run('daily', HOUR, {
    error: `ENOENT: no such file, open '${root}/data/key.json' for ann@example.com\ntoken=abc123def456 in /home/deploy/.config/x`,
  });
  run('razorpay-sync', HOUR, { error: `Request to https://api.example.com/v1/orders?key=1 failed ${'x'.repeat(500)}` });
  const { jobs, runs } = cron.summary();
  const { error } = jobs[0].last;
  expect(error).toContain("open './data/key.json'");
  expect(error).toContain('[email]');
  expect(error).toContain('[path]');
  expect(error).not.toMatch(/ann@|abc123|deploy|\n/);
  expect(error).not.toContain(root);
  expect(jobs[1].last.error).toContain('https://api.example.com/v1/orders failed');
  // Also as Node names a module, after a colon, in another top folder and encoded.
  run('store-sales', HOUR, {
    error: 'failed at file:///home/deploy/other/x.js:3, open:/Home/deploy/y, /www/wwwroot/site/z and %2Fhome%2Fdeploy%2Fq',
  });
  const sales = cron.summary().jobs.find(({ name }) => name === 'store-sales').last.error;
  expect(sales).toBe('failed at [path]:3, open:[path], [path] and [path]');
  expect(jobs[1].last.error.length).toBeLessThanOrEqual(300);
  expect(JSON.stringify(runs)).not.toContain('pid');
});

it('answers without any run, and when the jobs of the process can not be listed', () => {
  expect(cron.summary()).toMatchObject({ now: NOW, alerts: [], runs: [], totals: { day: { runs: 0, failed: 0, interrupted: 0 } } });
  run('daily', HOUR);
  const broken = createCronInsights(db, {
    jobs: () => {
      throw new Error('No jobs');
    },
    now: () => NOW,
    isRunning: () => false,
    ensureTables: () => {},
  });
  expect(broken.summary().jobs).toMatchObject([{ name: 'daily', scheduled: false }]);
});

it('makes sure of its tables once, before the first answer', () => {
  const ensureTables = vi.fn();
  const { summary } = createCronInsights(db, { jobs: () => [], now: () => NOW, isRunning: () => false, ensureTables });
  expect(ensureTables).not.toHaveBeenCalled();
  summary();
  summary();
  expect(ensureTables).toHaveBeenCalledOnce();
});

it('calls an old run without an end interrupted, also if a process has its number', () => {
  // After a restart of the server the number belongs to another program.
  run('daily', 25 * HOUR, { seconds: null, pid: ALIVE });
  run('razorpay-sync', 23 * HOUR, { seconds: null, pid: ALIVE });
  const { jobs, problems, totals } = cron.summary();
  expect(jobs.map(({ last }) => last.status)).toEqual(['interrupted', 'running']);
  expect(jobs[0].counts.interrupted).toBe(1);
  expect(problems.map(({ job }) => job)).toEqual(['daily']);
  expect(totals.month.interrupted).toBe(1);
});

it('describes every job that is scheduled, and knows the job of every name that failures are counted under', () => {
  const files = fs.readdirSync('server/crons').map((name) => fs.readFileSync(`server/crons/${name}`, 'utf8'));
  const names = [...files.join('\n').matchAll(/(?<![\w.])schedule\('([\w-]+)'/g)].map(([, name]) => name);
  expect(names.length).toBeGreaterThanOrEqual(6);
  for (const name of names) expect([name, typeof DESCRIPTIONS[name]]).toEqual([name, 'string']);
  const sources = [...files, ...fs.readdirSync('server/lib').map((name) => fs.readFileSync(`server/lib/${name}`, 'utf8'))].join('\n');
  const labels = [...sources.matchAll(/createNotifier\('([^']+)'/g)].map(([, label]) => label);
  expect(labels.length).toBeGreaterThanOrEqual(3);
  for (const label of labels) expect([label, names.includes(ALERT_JOBS[label])]).toEqual([label, true]);
});
