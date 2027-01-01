const fs = require('node:fs/promises');
const path = require('node:path');
const log = require('./log')('admin');

/**
 * The state of the server for the admin Health tab: checks that say whether all is well, and facts about the machine, every
 * worker (as each saved them to `traffic_worker`) and the databases. It only reads, and only what is cheap, because the worker that answers also serves the site:
 * no check reads a whole file. Nothing about the machine that could help to find or enter it is sent (no host name,
 * addresses, users, paths or settings of the environment, except its name, `NODE_ENV`).
 */

const MINUTE = 60;
const DAY_MS = 86400000;
/** Workers save the minute that is going every 5 seconds, so a history this old is not written any more. */
const STALE_MS = 5 * MINUTE * 1000;
/** As the recorder of the traffic: a worker that saved nothing for this long has stopped. */
const WORKER_TIMEOUT_MS = 16000;
/** As `ActiveRun`: a run without a heartbeat for this long no longer counts. */
const RUN_STALE_MS = 5 * MINUTE * 1000;
const EARNINGS = 'earnings';
const ERROR_LEVEL = 3;
/** The latest error lines that are looked at, so that a full log never holds up the worker. */
const MAX_LINES = 5000;
const MAX_NAMED = 5;
const FULL = 2;
/** A number that was saved as one or as a text, such as the number that pm2 gives a worker. */
const numberOf = (value) => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
/** Which of two workers with the same number started later, or saved later if that is unknown. */
const newer = (a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) > 0 || ((a.startedAt ?? 0) === (b.startedAt ?? 0) && a.seen > b.seen);
/** As in adminCron.js: no job takes this long. */
const LONGEST_RUN_MS = 86400000;
/** Shares of the disk that are free. */
const DISK = { warning: 0.15, bad: 0.05 };
/** Shares of the memory that are used. */
const MEMORY = { warning: 0.9, bad: 0.97 };
/** Share of the requests that may fail with a server error before it is more than a warning. */
const ERROR_SHARE = 0.01;
const BACKUP = { job: 'backup-check', label: 'Backup check' };
const FILES = { main: 'db.sqlite3', traffic: 'traffic.sqlite3', logs: 'logs.sqlite3' };
const ORDER = ['good', 'warning', 'bad'];

/**
 * @param {import('better-sqlite3').Database} db
 * @param {object} options
 * @param {() => import('better-sqlite3').Database} options.getTrafficDb
 * @param {() => import('better-sqlite3').Database} options.getLogDb
 * @param {() => { name: string }[]} options.jobs The cron jobs of this process
 * @param {string} options.dataDir
 * @param {{ disk: () => Promise<{ total: number, free: number, used: number } | null> }} options.storage
 * @param {() => number} [options.now]
 * @param {typeof import('node:os')} [options.os]
 * @param {NodeJS.Process} [options.proc]
 * @param {(pid: number) => boolean} [options.isRunning]
 * @param {string | null} [options.version] Of the app
 */
/** The server also runs where only its own folder is, and then nobody knows the version. */
function appVersion() {
  try {
    return require('../../package.json').version;
  } catch {
    return null;
  }
}

function createHealth(
  db,
  {
    getTrafficDb,
    getLogDb,
    jobs,
    dataDir,
    storage,
    now = Date.now,
    os = require('node:os'),
    proc = process,
    isRunning = require('./isRunning'),
    version = appVersion(),
  },
) {
  /** What can't be read is logged once, here, and the checks that need it say so. */
  function attempt(message, read) {
    try {
      return read();
    } catch (error) {
      log.error(message, { error });
      return null;
    }
  }

  function readMain() {
    return attempt('Main database not read for the health check', () => ({
      answers: db.prepare('SELECT 1').pluck().get() === 1,
      journal: db.pragma('journal_mode', { simple: true }),
      synchronous: db.pragma('synchronous', { simple: true }),
      schema: db.prepare('SELECT MAX(version) FROM schema_version').pluck().get(),
      pageSize: db.pragma('page_size', { simple: true }),
      pages: db.pragma('page_count', { simple: true }),
      freePages: db.pragma('freelist_count', { simple: true }),
    }));
  }

  function readTraffic() {
    return attempt('Traffic history not read for the health check', () => {
      const traffic = getTrafficDb();
      const time = now();
      const since = Math.floor((time - DAY_MS) / 1000 / MINUTE) * MINUTE;
      const last = traffic.prepare('SELECT MAX(minute) FROM traffic_minute').pluck().get();
      return {
        journal: traffic.pragma('journal_mode', { simple: true }),
        last: last === null ? null : last * 1000,
        workers: traffic
          .prepare('SELECT seen_at AS seenAt, data FROM traffic_worker WHERE seen_at >= ?')
          .all(time - WORKER_TIMEOUT_MS)
          .map((row) => readWorker(row, time))
          // A worker that a deploy replaced is still there for some seconds, under the number of the new one.
          .filter((worker, _index, all) => worker.number === null || !all.some((other) => other.number === worker.number && newer(other, worker)))
          .map(({ startedAt: _startedAt, ...worker }) => worker)
          .sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity) || (a.pid ?? 0) - (b.pid ?? 0)),
        requests: traffic
          .prepare(
            `SELECT COALESCE(SUM(api + web), 0) AS total, COALESCE(SUM(server_errors), 0) AS serverErrors, COALESCE(SUM(client_errors), 0) AS refused
             FROM traffic_minute WHERE minute >= ?`,
          )
          .get(since),
        uptime: uptime(traffic, time),
      };
    });
  }

  function readLogs() {
    return attempt('Log not read for the health check', () => {
      const logs = getLogDb();
      // The latest lines have the highest ids, so only those are read.
      const { errors, rows } = logs
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN last_at >= ? THEN count END), 0) AS errors, COUNT(*) AS rows
           FROM (SELECT count, last_at FROM log WHERE level = ? ORDER BY id DESC LIMIT ?)`,
        )
        .get(now() - DAY_MS, ERROR_LEVEL, MAX_LINES);
      return { journal: logs.pragma('journal_mode', { simple: true }), errors, capped: rows === MAX_LINES };
    });
  }

  /** The state of the latest run of each job, and the jobs that failed several times in a row. */
  function readJobs() {
    return attempt('Cron jobs not read for the health check', () => {
      const alerts = new Map(
        db
          .prepare('SELECT label, failures FROM cron_alert WHERE failures > 0 ORDER BY label')
          .all()
          .map(({ label, failures }) => [label, failures]),
      );
      const latest = db.prepare(
        'SELECT pid, started_at AS startedAt, finished_at AS finishedAt, error FROM cron_run WHERE job = ? ORDER BY scheduled_at DESC LIMIT 1',
      );
      const runs = jobs().map(({ name }) => {
        const run = latest.get(name);
        return { name, state: run ? stateOf(run) : 'waiting' };
      });
      return { alerts, runs };
    });
  }

  function stateOf({ pid, startedAt, finishedAt, error }) {
    // SQLite writes the start in UTC without saying so. A run that is older than any job takes was interrupted, also if a
    // process has its number, which is another program after a restart of the server.
    const started = Date.parse(`${String(startedAt).replace(' ', 'T')}Z`) || 0;
    if (!finishedAt) return now() - started < LONGEST_RUN_MS && isRunning(pid) ? 'running' : 'interrupted';
    return error ? 'failed' : 'done';
  }

  function earningsRunning() {
    return attempt('Earnings run not read for the health check', () =>
      Boolean(db.prepare('SELECT 1 FROM active_run WHERE name = ? AND seen_at > ? LIMIT 1').get(EARNINGS, now() - RUN_STALE_MS)),
    );
  }

  /**
   * What a worker saved about itself, every few seconds (traffic.js). One of a version before may have saved less.
   * @returns {{ number: number | null, pid: number | null, current: boolean, uptime: number | null, memory: number | null, heapUsed: number | null, openRequests: number | null, longestPause: number | null, seen: number }}
   */
  function readWorker({ seenAt, data }, time) {
    let saved = {};
    try {
      saved = JSON.parse(data) || {};
    } catch {
      // Shown without its numbers.
    }
    const pid = numberOf(saved.pid);
    const startedAt = numberOf(saved.startedAt);
    return {
      number: numberOf(saved.number),
      pid,
      current: pid !== null && pid === proc.pid,
      uptime: startedAt === null ? null : Math.max(0, time - startedAt),
      memory: numberOf(saved.processMemory),
      heapUsed: numberOf(saved.heapUsed),
      openRequests: numberOf(saved.openRequests),
      // The longest time that it was busy with one piece of work, in the seconds before it saved.
      longestPause: numberOf(saved.loopMax),
      startedAt,
      seen: seenAt,
    };
  }

  function readServer(workers) {
    const cpus = os.cpus();
    const total = os.totalmem();
    const free = os.freemem();
    const time = now();
    return {
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      cpu: cpus[0]?.model?.trim() || null,
      cores: cpus.length,
      load: os.loadavg(),
      memory: { total, free, used: Math.max(0, total - free) },
      uptime: Math.round(os.uptime() * 1000),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      // Minutes ahead of UTC.
      utcOffset: -new Date(time).getTimezoneOffset(),
      time,
      workers,
    };
  }

  /** The same for all workers, except for some seconds during a deploy. */
  function readApp() {
    return { node: proc.version, environment: proc.env.NODE_ENV || 'development', version };
  }

  /** The size of a database and of its write-ahead log, which has the latest rows. */
  async function sizes(file) {
    const size = (name) =>
      fs.stat(path.join(dataDir, name)).then(
        (stats) => stats.size,
        () => null,
      );
    const [bytes, wal] = await Promise.all([size(file), size(`${file}-wal`)]);
    return { size: bytes, wal: wal ?? 0 };
  }

  async function readDatabases(main, traffic, logs) {
    const [mainFile, trafficFile, logFile] = await Promise.all(Object.values(FILES).map(sizes));
    return {
      main: {
        ...mainFile,
        journal: main?.journal ?? null,
        synchronous: main ? main.synchronous === FULL : null,
        schema: main?.schema ?? null,
        pageSize: main?.pageSize ?? null,
        pages: main?.pages ?? null,
        freePages: main?.freePages ?? null,
      },
      traffic: { ...trafficFile, journal: traffic?.journal ?? null },
      logs: { ...logFile, journal: logs?.journal ?? null },
    };
  }

  function createChecks({ main, traffic, logs, cron, earnings, disk, server }) {
    const unread = { status: 'warning', text: 'Traffic history unavailable' };
    const list = [
      { id: 'database', name: 'Main database', ...checkMain(main) },
      { id: 'traffic', name: 'Traffic history', ...checkTraffic(traffic, now()) },
      { id: 'logs', name: 'Log database', ...(logs ? { status: 'good', text: 'Readable' } : { status: 'bad', text: 'Could not be read' }) },
      { id: 'disk', name: 'Disk space', ...checkDisk(disk) },
      { id: 'memory', name: 'Memory', ...checkMemory(server.memory) },
      { id: 'load', name: 'Load', ...checkLoad(server) },
      { id: 'server-errors', name: 'Server errors', ...(traffic ? checkErrors(traffic.requests) : unread) },
      { id: 'error-lines', name: 'Errors in the log', ...checkLines(logs) },
      { id: 'cron', name: 'Cron jobs', ...checkJobs(cron) },
    ];
    if (cron?.runs.some(({ name }) => name === BACKUP.job)) list.push({ id: 'backup', name: 'Backup test', ...checkBackup(cron) });
    list.push({ id: 'earnings', name: 'Monthly earnings run', ...checkEarnings(earnings) });
    return list;
  }

  async function summary() {
    const main = readMain();
    const traffic = readTraffic();
    const logs = readLogs();
    const server = readServer(traffic?.workers.length ?? null);
    const [disk, databases] = await Promise.all([
      storage.disk().catch((error) => {
        log.error('Disk space not read for the health check', { error });
        return null;
      }),
      readDatabases(main, traffic, logs),
    ]);
    const checks = createChecks({ main, traffic, logs, cron: readJobs(), earnings: earningsRunning(), disk, server });
    return {
      status: overall(checks),
      checks,
      server,
      app: readApp(),
      workers: traffic?.workers ?? null,
      databases,
      disk,
      requests: traffic?.requests ?? null,
      uptime: traffic?.uptime ?? null,
    };
  }

  return { summary };
}

/** The worst of the checks, with how many there are of each. */
function overall(checks) {
  const counts = { good: 0, warning: 0, bad: 0 };
  for (const { status } of checks) counts[status] += 1;
  return { status: ORDER.findLast((status) => counts[status]) || 'good', total: checks.length, ...counts };
}

function checkMain(main) {
  if (!main?.answers) return { status: 'bad', text: 'Does not answer' };
  if (main.journal !== 'wal') return { status: 'warning', text: 'Answers, but is not in WAL mode' };
  if (main.synchronous !== FULL) return { status: 'warning', text: 'Answers, but commits are not fully synced to disk' };
  return { status: 'good', text: 'Answers, in WAL mode with full sync' };
}

function checkTraffic(traffic, time) {
  if (!traffic) return { status: 'bad', text: 'Could not be read' };
  if (traffic.last === null) return { status: 'warning', text: 'Nothing recorded yet' };
  const minutes = Math.floor((time - traffic.last) / 60000);
  if (time - traffic.last > STALE_MS) return { status: 'warning', text: `Nothing saved for ${count(minutes, 'minute')}` };
  return { status: 'good', text: 'Readable, and saved within the last minutes' };
}

function checkDisk(disk) {
  if (!disk?.total) return { status: 'warning', text: 'Could not be measured' };
  const share = disk.free / disk.total;
  const text = `${percent(share)} free`;
  if (share < DISK.bad) return { status: 'bad', text };
  return { status: share < DISK.warning ? 'warning' : 'good', text };
}

function checkMemory({ total, used }) {
  if (!total) return { status: 'warning', text: 'Could not be measured' };
  const share = used / total;
  const text = `${percent(share)} used`;
  if (share >= MEMORY.bad) return { status: 'bad', text };
  return { status: share >= MEMORY.warning ? 'warning' : 'good', text };
}

/** The average of 5 minutes, because that of one minute jumps with every job. */
function checkLoad({ load, cores }) {
  const average = load[1];
  const text = `${average.toFixed(2)} on ${count(cores, 'core')}, average of 5 minutes`;
  if (!cores) return { status: 'warning', text: 'Could not be measured' };
  if (average > cores * 2) return { status: 'bad', text };
  return { status: average > cores ? 'warning' : 'good', text };
}

function checkErrors({ total, serverErrors }) {
  if (!serverErrors) return { status: 'good', text: `None in ${count(total, 'request')}, last 24 hours` };
  const text = `${serverErrors.toLocaleString('en')} of ${count(total, 'request')}, last 24 hours`;
  return { status: serverErrors > total * ERROR_SHARE ? 'bad' : 'warning', text };
}

function checkLines(logs) {
  if (!logs) return { status: 'warning', text: 'Log unavailable' };
  if (!logs.errors) return { status: 'good', text: 'None, last 24 hours' };
  return { status: 'warning', text: `${logs.capped ? 'Over ' : ''}${count(logs.errors, 'error line')}, last 24 hours` };
}

function checkJobs(cron) {
  if (!cron) return { status: 'bad', text: 'Could not be read' };
  const runs = cron.runs.filter(({ name }) => name !== BACKUP.job);
  const failing = [...cron.alerts].filter(([label]) => label !== BACKUP.label).map(([label, failures]) => `${label} (${failures} in a row)`);
  const failed = runs.filter(({ state }) => state === 'failed').map(({ name }) => name);
  const interrupted = runs.filter(({ state }) => state === 'interrupted').map(({ name }) => name);
  const problems = [
    failing.length && `Failing: ${names(failing)}`,
    failed.length && `Last run failed: ${names(failed)}`,
    interrupted.length && `Last run interrupted: ${names(interrupted)}`,
  ].filter(Boolean);
  if (problems.length) return { status: failing.length || failed.length ? 'bad' : 'warning', text: problems.join('. ') };
  if (!runs.length) return { status: 'warning', text: 'This worker has no scheduled jobs' };
  return { status: 'good', text: `The last run of all ${count(runs.length, 'job')} worked` };
}

/** Only with `BACKUP_CHECK`, which schedules the job. */
function checkBackup(cron) {
  const failures = cron.alerts.get(BACKUP.label);
  if (failures) return { status: 'bad', text: `The backup could not be restored, ${count(failures, 'time')} in a row` };
  const { state } = cron.runs.find(({ name }) => name === BACKUP.job);
  if (state === 'waiting') return { status: 'warning', text: 'Not tested yet' };
  if (state === 'running') return { status: 'good', text: 'Being tested now' };
  if (state === 'interrupted') return { status: 'warning', text: 'The last test was interrupted' };
  return state === 'failed' ? { status: 'bad', text: 'The last test failed' } : { status: 'good', text: 'The last restore of the backup worked' };
}

function checkEarnings(running) {
  if (running === null) return { status: 'warning', text: 'Could not be read' };
  return { status: 'good', text: running ? 'Running now, deploys wait for it' : 'Not running now' };
}

function names(list) {
  const shown = list.slice(0, MAX_NAMED).join(', ');
  return list.length > MAX_NAMED ? `${shown} and ${list.length - MAX_NAMED} more` : shown;
}

function percent(share) {
  return `${Math.round(share * 100)}%`;
}

function count(number, one) {
  return `${number.toLocaleString('en')} ${number === 1 ? one : `${one}s`}`;
}

/** The history that the downtime is read from, in seconds per minute, days and listed outages. */
const UPTIME_MINUTE = 60;
const UPTIME_DAYS = 30;
const UPTIME_LISTED = 10;

/**
 * When the server didn't run. Workers save every minute, also without any requests, so a missing minute means that
 * none was running. What they can't write they save later, so a locked database leaves no gap.
 * @param {import('better-sqlite3').Database} traffic
 * @param {number} [now] In ms
 */
function uptime(traffic, now = Date.now()) {
  const from = Math.floor((now - UPTIME_DAYS * 86400000) / 1000 / UPTIME_MINUTE) * UPTIME_MINUTE;
  const { first, last } = traffic.prepare('SELECT MIN(minute) AS first, MAX(minute) AS last FROM traffic_minute WHERE minute >= ?').get(from);
  if (first === null) return { since: null, share: null, down: 0, count: 0, outages: [] };
  // An outage may have started before. Only its part from there on counts.
  const before = traffic.prepare('SELECT MAX(minute) FROM traffic_minute WHERE minute < ?').pluck().get(from);
  const start = before === null ? first : from;
  const outages = traffic
    .prepare(
      `SELECT MAX(previous + ${UPTIME_MINUTE}, @start) AS start, minute - MAX(previous + ${UPTIME_MINUTE}, @start) AS seconds
       FROM (SELECT minute, LAG(minute) OVER (ORDER BY minute) AS previous FROM traffic_minute WHERE minute >= @read)
       WHERE minute - previous > ${UPTIME_MINUTE} AND minute > @start ORDER BY minute DESC`,
    )
    .all({ start, read: before ?? first });
  const down = outages.reduce((total, { seconds }) => total + seconds, 0);
  return {
    since: start * 1000,
    share: 1 - down / (last + UPTIME_MINUTE - start),
    down: down * 1000,
    count: outages.length,
    outages: outages.slice(0, UPTIME_LISTED).map((outage) => ({ start: outage.start * 1000, duration: outage.seconds * 1000 })),
  };
}

module.exports = { createHealth, uptime };
