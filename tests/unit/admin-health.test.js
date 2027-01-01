const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createHealth, uptime } = require('../../server/lib/adminHealth');
const { openLogDb } = require('../../server/lib/logDb');
const { openTrafficDb } = require('../../server/lib/trafficDb');

const NOW = Date.parse('2026-12-25T10:00:30Z');
const MINUTE = Math.floor(NOW / 60000) * 60;
const GB = 1e9;
let dir;
let db;
let traffic;
let logs;
let machine;
let disk;
let jobs;
let alive;
let health;

const fakeOs = () => ({
  platform: () => 'linux',
  release: () => '6.8.0',
  arch: () => 'x64',
  cpus: () => Array.from({ length: 4 }, () => ({ model: ' Fast CPU ' })),
  loadavg: () => machine.load,
  totalmem: () => 8 * GB,
  freemem: () => machine.free,
  uptime: () => 3600,
  hostname: () => 'secret-host',
});
const proc = {
  version: 'v24.11.0',
  pid: 4321,
  env: { NODE_ENV: 'production', PG_KEY_SECRET: 'never-sent' },
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-'));
  db = new Database(path.join(dir, 'db.sqlite3'));
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.exec(`
    CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO schema_version VALUES (1, 'a'), (57, 'b');
    CREATE TABLE cron_run (job TEXT NOT NULL, scheduled_at TEXT NOT NULL, pid INTEGER NOT NULL, started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      finished_at TIMESTAMP, error TEXT, PRIMARY KEY (job, scheduled_at)) WITHOUT ROWID;
    CREATE TABLE cron_alert (label TEXT PRIMARY KEY, failures INTEGER NOT NULL DEFAULT 0, emailed_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE active_run (id INTEGER PRIMARY KEY, name TEXT NOT NULL, pid INTEGER NOT NULL, detail TEXT, seen_at INTEGER NOT NULL);
  `);
  traffic = openTrafficDb(path.join(dir, 'traffic.sqlite3'));
  logs = openLogDb(path.join(dir, 'logs.sqlite3'));
  machine = { load: [0.5, 0.75, 1], free: 6 * GB };
  disk = { total: 100 * GB, free: 40 * GB, used: 55 * GB };
  jobs = [{ name: 'clean-db' }, { name: 'store-sales' }];
  alive = false;
  health = create();
});

afterEach(() => {
  for (const database of [db, traffic, logs]) database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function create(options = {}) {
  return createHealth(db, {
    getTrafficDb: () => traffic,
    getLogDb: () => logs,
    jobs: () => jobs,
    dataDir: dir,
    storage: { disk: async () => disk },
    now: () => NOW,
    os: fakeOs(),
    proc,
    isRunning: () => alive,
    version: '1.2.3',
    ...options,
  });
}

const minute = (at, { api = 0, web = 0, refused = 0, errors = 0 } = {}) =>
  traffic
    .prepare("INSERT INTO traffic_minute(minute,api,web,client_errors,server_errors,latency) VALUES(?,?,?,?,?,'[]')")
    .run(at, api, web, refused, errors);
const line = (level, at, count = 1) =>
  logs
    .prepare("INSERT INTO log(key,level,area,message,details,stack,first_at,last_at,count,size) VALUES(?,?,'db','Broken','','',?,?,?,200)")
    .run(`${level}-${at}`, level, at, at, count);
const run = (job, scheduledAt, { finished = true, error = null } = {}) =>
  db
    .prepare('INSERT INTO cron_run (job, scheduled_at, pid, finished_at, error) VALUES (?, ?, 99, ?, ?)')
    .run(job, scheduledAt, finished ? '2026-12-25 04:00:05' : null, error);
const check = (summary, id) => summary.checks.find((item) => item.id === id);
const state = (summary, id) => check(summary, id).status;

it('passes every check on a server that is well', async () => {
  minute(MINUTE, { api: 90, web: 10, refused: 7 });
  run('clean-db', '2026-12-25T04:00:00Z');
  run('store-sales', '2026-12-25T09:00:00Z');
  const summary = await health.summary();
  expect(summary.checks.map(({ id, status }) => [id, status])).toEqual(
    ['database', 'traffic', 'logs', 'disk', 'memory', 'load', 'server-errors', 'error-lines', 'cron', 'earnings'].map((id) => [id, 'good']),
  );
  expect(summary.status).toEqual({ status: 'good', total: 10, good: 10, warning: 0, bad: 0 });
  expect(check(summary, 'database').text).toBe('Answers, in WAL mode with full sync');
  expect(check(summary, 'cron').text).toBe('The last run of all 2 jobs worked');
  expect(summary.requests).toEqual({ total: 100, serverErrors: 0, refused: 7 });
  for (const item of summary.checks) expect(item).toEqual({ id: item.id, name: expect.any(String), status: 'good', text: expect.any(String) });
});

it('describes the machine and every worker without what could help to enter it', async () => {
  const saved = (number, pid, more = {}) => JSON.stringify({ number, pid, startedAt: NOW - 7200000, processMemory: 200e6, heapUsed: 80e6, ...more });
  traffic
    .prepare("INSERT INTO traffic_worker VALUES ('a', ?, ?), ('b', ?, ?), ('old', ?, '{}'), ('gone', ?, '{}')")
    // pm2 gives the number as a text. The third one is of a version before, which saved less.
    .run(
      NOW - 1000,
      saved('1', 4321, { openRequests: 3, loopDelay: 12.5, loopMax: 180.4 }),
      NOW - 15000,
      saved('0', 4300, { openRequests: 0, loopDelay: 0, loopMax: 0 }),
      NOW - 2000,
      NOW - 17000,
    );
  const summary = await health.summary();
  expect(summary.server).toEqual({
    platform: 'linux',
    release: '6.8.0',
    arch: 'x64',
    cpu: 'Fast CPU',
    cores: 4,
    load: [0.5, 0.75, 1],
    memory: { total: 8 * GB, free: 6 * GB, used: 2 * GB },
    uptime: 3600000,
    timeZone: expect.any(String),
    utcOffset: expect.any(Number),
    time: NOW,
    workers: 3,
  });
  expect(summary.app).toEqual({ node: 'v24.11.0', environment: 'production', version: '1.2.3' });
  const worker = { uptime: 7200000, memory: 200e6, heapUsed: 80e6 };
  // By their number, and the one that stopped is left out.
  expect(summary.workers).toEqual([
    { ...worker, number: 0, pid: 4300, current: false, openRequests: 0, longestPause: 0, seen: NOW - 15000 },
    { ...worker, number: 1, pid: 4321, current: true, openRequests: 3, longestPause: 180.4, seen: NOW - 1000 },
    { number: null, pid: null, current: false, uptime: null, memory: null, heapUsed: null, openRequests: null, longestPause: null, seen: NOW - 2000 },
  ]);
  expect(summary.disk).toEqual(disk);
  const sent = JSON.stringify(summary);
  for (const secret of ['secret-host', 'never-sent', dir]) expect(sent).not.toContain(secret);
});

it('measures the databases with their write-ahead logs', async () => {
  const { databases } = await health.summary();
  expect(databases.main).toEqual({
    size: fs.statSync(path.join(dir, 'db.sqlite3')).size,
    wal: fs.statSync(path.join(dir, 'db.sqlite3-wal')).size,
    journal: 'wal',
    synchronous: true,
    schema: 57,
    pageSize: 4096,
    pages: db.pragma('page_count', { simple: true }),
    freePages: 0,
  });
  expect(databases.main.wal).toBeGreaterThan(0);
  expect(databases.traffic).toMatchObject({ size: expect.any(Number), journal: 'wal' });
  expect(databases.logs).toMatchObject({ size: expect.any(Number), journal: 'wal' });
  // A file that is not there has no size, which is not an error.
  expect((await create({ dataDir: path.join(dir, 'missing') }).summary()).databases.traffic).toEqual({ size: null, wal: 0, journal: 'wal' });
});

it('warns about a main database that loses commits or blocks readers', async () => {
  db.pragma('synchronous = NORMAL');
  let summary = await health.summary();
  expect(check(summary, 'database')).toMatchObject({ status: 'warning', text: 'Answers, but commits are not fully synced to disk' });
  expect(summary.databases.main.synchronous).toBe(false);
  db.pragma('journal_mode = DELETE');
  summary = await health.summary();
  expect(check(summary, 'database')).toMatchObject({ status: 'warning', text: 'Answers, but is not in WAL mode' });
  expect(summary.status).toMatchObject({ status: 'warning', warning: 2, bad: 0 });
});

it('counts the requests and server errors of 24 hours only', async () => {
  minute(MINUTE, { api: 150, web: 50, errors: 1, refused: 5 });
  minute(MINUTE - 86400, { api: 100, errors: 2 });
  minute(MINUTE - 86460, { api: 1000, errors: 500 });
  let summary = await health.summary();
  expect(summary.requests).toEqual({ total: 300, serverErrors: 3, refused: 5 });
  expect(check(summary, 'server-errors')).toMatchObject({ status: 'warning', text: '3 of 300 requests, last 24 hours' });
  minute(MINUTE - 60, { api: 10, errors: 10 });
  summary = await health.summary();
  expect(state(summary, 'server-errors')).toBe('bad');
  expect(summary.status).toMatchObject({ status: 'bad', bad: 1 });
});

it('notices a traffic history that is no longer written, and gives the uptime', async () => {
  expect(check(await health.summary(), 'traffic')).toMatchObject({ status: 'warning', text: 'Nothing recorded yet' });
  minute(MINUTE - 600);
  minute(MINUTE - 420);
  const summary = await health.summary();
  expect(check(summary, 'traffic')).toMatchObject({ status: 'warning', text: 'Nothing saved for 7 minutes' });
  expect(summary.uptime).toEqual({
    since: (MINUTE - 600) * 1000,
    share: 1 - 120 / 240,
    down: 120000,
    count: 1,
    outages: [{ start: (MINUTE - 540) * 1000, duration: 120000 }],
  });
  minute(MINUTE - 240);
  expect(state(await health.summary(), 'traffic')).toBe('good');
});

it('warns when the disk, the memory or the processors are nearly used up', async () => {
  disk = { total: 100 * GB, free: 14 * GB, used: 86 * GB };
  machine = { load: [9, 4.5, 1], free: 0.7 * GB };
  let summary = await health.summary();
  expect(check(summary, 'disk')).toMatchObject({ status: 'warning', text: '14% free' });
  expect(check(summary, 'memory')).toMatchObject({ status: 'warning', text: '91% used' });
  expect(check(summary, 'load')).toMatchObject({ status: 'warning', text: '4.50 on 4 cores, average of 5 minutes' });
  disk = { total: 100 * GB, free: 4 * GB, used: 96 * GB };
  machine = { load: [1, 8.5, 1], free: 0.1 * GB };
  summary = await health.summary();
  expect(['disk', 'memory', 'load'].map((id) => state(summary, id))).toEqual(['bad', 'bad', 'bad']);
  disk = null;
  expect(check(await health.summary(), 'disk')).toMatchObject({ status: 'warning', text: 'Could not be measured' });
});

it('counts the error lines of 24 hours, and no warnings', async () => {
  line(3, NOW - 3600000, 4);
  line(3, NOW - 1000);
  line(3, NOW - 2 * 86400000, 50);
  line(2, NOW - 1000, 9);
  expect(check(await health.summary(), 'error-lines')).toMatchObject({ status: 'warning', text: '5 error lines, last 24 hours' });
});

it('names the jobs that fail, and tells a run that goes on from one that was interrupted', async () => {
  run('clean-db', '2026-12-24T04:00:00Z', { error: 'no such table: secret_table' });
  run('clean-db', '2026-12-25T04:00:00Z');
  run('store-sales', '2026-12-25T09:00:00Z', { finished: false });
  alive = true;
  expect(state(await health.summary(), 'cron')).toBe('good');
  alive = false;
  expect(check(await health.summary(), 'cron')).toMatchObject({ status: 'warning', text: 'Last run interrupted: store-sales' });
  run('clean-db', '2026-12-26T04:00:00Z', { error: 'no such table: secret_table' });
  db.prepare("INSERT INTO cron_alert (label, failures) VALUES ('Store sales', 3), ('Daily', 0)").run();
  const summary = await health.summary();
  expect(check(summary, 'cron')).toMatchObject({
    status: 'bad',
    text: 'Failing: Store sales (3 in a row). Last run failed: clean-db. Last run interrupted: store-sales',
  });
  expect(JSON.stringify(summary)).not.toContain('secret_table');
});

it('checks the backup test only where it is scheduled, apart from the other jobs', async () => {
  db.prepare("INSERT INTO cron_alert (label, failures) VALUES ('Backup check', 2)").run();
  expect(check(await health.summary(), 'backup')).toBeUndefined();
  jobs = [{ name: 'backup-check' }, { name: 'clean-db' }];
  let summary = await health.summary();
  expect(check(summary, 'backup')).toMatchObject({ status: 'bad', text: 'The backup could not be restored, 2 times in a row' });
  expect(state(summary, 'cron')).toBe('good');
  db.prepare('UPDATE cron_alert SET failures = 0').run();
  expect(check(await health.summary(), 'backup')).toMatchObject({ status: 'warning', text: 'Not tested yet' });
  run('backup-check', '2026-12-25T04:40:00Z');
  summary = await health.summary();
  expect(check(summary, 'backup')).toMatchObject({ status: 'good', text: 'The last restore of the backup worked' });
  expect(summary.checks.map(({ id }) => id).slice(-2)).toEqual(['backup', 'earnings']);
});

it('says when the monthly earnings run is going, which is no problem', async () => {
  db.prepare("INSERT INTO active_run (name, pid, seen_at) VALUES ('earnings', 1, ?)").run(NOW - 6 * 60000);
  expect(check(await health.summary(), 'earnings')).toMatchObject({ status: 'good', text: 'Not running now' });
  db.prepare("INSERT INTO active_run (name, pid, seen_at) VALUES ('earnings', 1, ?)").run(NOW - 60000);
  expect(check(await health.summary(), 'earnings')).toMatchObject({ status: 'good', text: 'Running now, deploys wait for it' });
});

it('still answers when a database or the disk cannot be read', async () => {
  const broken = () => {
    throw new Error('disk I/O error');
  };
  const summary = await create({ getTrafficDb: broken, getLogDb: broken, storage: { disk: async () => broken() } }).summary();
  expect(['traffic', 'logs', 'disk', 'server-errors', 'error-lines'].map((id) => state(summary, id))).toEqual([
    'bad',
    'bad',
    'warning',
    'warning',
    'warning',
  ]);
  expect([summary.requests, summary.uptime, summary.disk, summary.server.workers, summary.workers]).toEqual([null, null, null, null, null]);
  expect(summary.databases.traffic.journal).toBeNull();
  expect(summary.status.status).toBe('bad');
  expect(JSON.stringify(summary)).not.toContain('I/O');

  db.exec('DROP TABLE schema_version; DROP TABLE cron_run; DROP TABLE active_run');
  const worse = await health.summary();
  expect(['database', 'cron', 'earnings'].map((id) => check(worse, id).text)).toEqual(['Does not answer', 'Could not be read', 'Could not be read']);
  expect(worse.databases.main).toMatchObject({ journal: null, schema: null, size: expect.any(Number) });
});

it('finds the minutes in which the server did not run', () => {
  const start = Math.floor(NOW / 86400000) * 86400;
  for (const at of [start, start + 60, start + 240, start + 300, start + 480, start + 540]) minute(at);
  expect(uptime(traffic, NOW)).toEqual({
    since: start * 1000,
    share: 0.6,
    down: 240000,
    count: 2,
    outages: [
      { start: (start + 360) * 1000, duration: 120000 },
      { start: (start + 120) * 1000, duration: 120000 },
    ],
  });
});

it('counts an outage that started before the last 30 days from there on', () => {
  const from = MINUTE - 30 * 86400;
  for (const at of [from - 600, from - 540, from + 300, from + 360, from + 420, from + 480, from + 540]) minute(at);
  expect(uptime(traffic, NOW)).toEqual({
    since: from * 1000,
    share: 0.5,
    down: 300000,
    count: 1,
    outages: [{ start: from * 1000, duration: 300000 }],
  });
});

it('does not count an outage that ended before the last 30 days', () => {
  const from = MINUTE - 30 * 86400;
  for (const at of [from - 600, from - 60, from, from + 60]) minute(at);
  expect(uptime(traffic, NOW)).toMatchObject({ since: from * 1000, share: 1, count: 0, outages: [] });
});

it('calls an old run without an end interrupted, also if a process has its number', async () => {
  db.prepare(
    "INSERT INTO cron_run (job, scheduled_at, pid, started_at) VALUES ('store-sales', '2026-12-24T09:00:00Z', 99, '2026-12-24 09:00:01')",
  ).run();
  alive = true;
  expect(check(await health.summary(), 'cron')).toMatchObject({ status: 'warning', text: 'Last run interrupted: store-sales' });
  db.prepare("UPDATE cron_run SET started_at = '2026-12-24 10:00:31'").run();
  expect(state(await health.summary(), 'cron')).toBe('good');
});

it('shows a worker only once after a deploy replaced it, and one whose state can not be read', async () => {
  const saved = (number, pid, startedAt) => JSON.stringify({ number, pid, startedAt });
  traffic
    .prepare("INSERT INTO traffic_worker VALUES ('before', ?, ?), ('after', ?, ?), ('broken', ?, 'not json'), ('alone', ?, ?)")
    // The worker of the version before saved last, moments before it ended. A clock that was set back gives no negative time.
    .run(
      NOW - 1000,
      saved('0', 4300, NOW - 7200000),
      NOW - 3000,
      saved('0', 4400, NOW - 4000),
      NOW - 2000,
      NOW - 2000,
      saved(null, 4500, NOW + 5000),
    );
  const { workers, server } = await health.summary();
  expect(workers.map(({ number, pid, uptime }) => [number, pid, uptime])).toEqual([
    [0, 4400, 4000],
    [null, null, null],
    [null, 4500, 0],
  ]);
  expect(server.workers).toBe(3);
  expect(workers[0]).not.toHaveProperty('startedAt');
});

it('reads what a worker really saves about itself, which the traffic of all workers leaves out', async () => {
  const { createTraffic } = require('../../server/lib/traffic');
  let time = NOW - 6000;
  const worker = createTraffic({
    now: () => time,
    getDb: () => traffic,
    sampleLoad: () => ({ cpu: 1, processMemory: 150e6, loopDelay: 2, loopMax: 40 }),
  });
  time = NOW - 1000;
  worker.tick();
  const [saved] = (await health.summary()).workers;
  expect(saved).toEqual({
    number: process.env.NODE_APP_INSTANCE === undefined ? null : Number(process.env.NODE_APP_INSTANCE),
    pid: process.pid,
    current: false,
    uptime: 6000,
    memory: 150e6,
    heapUsed: expect.any(Number),
    openRequests: 0,
    longestPause: 40,
    seen: NOW - 1000,
  });
  expect(saved.heapUsed).toBeGreaterThan(0);
  const { server } = worker.report('live');
  expect(server).toMatchObject({ workers: 1, processMemory: 150e6 });
  for (const key of ['pid', 'number', 'heapUsed', 'loopMax']) expect(server).not.toHaveProperty(key);
});
