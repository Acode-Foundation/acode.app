const path = require('node:path');
const redact = require('./redact');
const log = require('./log')('admin');

/**
 * The cron jobs for their admin tab: what is scheduled, how the runs went and which jobs keep failing. It reads
 * `cron_run` (one row per job and planned time, kept for 90 days) and `cron_alert`, and changes nothing. Days are UTC.
 */

const DAY = 86400000;
const DAYS = 30;
const LATEST = 50;
/**
 * No job takes this long. A run without an end that is older was interrupted, also if a process has its number: after a
 * restart of the server that is another program.
 */
const LONGEST_RUN = DAY;
const PROBLEMS = 20;
const ERROR_LENGTH = 300;
/** What `CronRun` writes when it repeats a run whose process stopped. It is about the attempt before, not this one. */
const REPEATED = 'Interrupted before';
const ROOT = path.resolve(__dirname, '../..');
/** Folders of the server say nothing to an admin, and the name of its account is in them. */
const OUTSIDE = /(?:\bfile:\/\/\/|(?<![\w./])\/)(?:home|Users|root|var|tmp|private|etc|usr|opt|srv|mnt|Volumes|www|data|app)\/[^\s"'`()<>,;:]*/gi;

/** What each job of server/crons/index.js does. */
const DESCRIPTIONS = {
  daily: 'Updates orders and refunds from Google Play, deletes expired data and refreshes sponsorships of the stores',
  'monthly-earnings': 'Calculates what developers earned in the month before',
  'interrupted-earnings': 'Holds the earnings of developers whose monthly run was interrupted',
  'store-sales': 'Loads the sales of Google Play and the App Store for the Revenue tab',
  'razorpay-sync': 'Checks open orders at Razorpay, and saves or cancels their purchases',
  'backup-check': 'Restores the copy of the database from its bucket and checks that it is current',
};

/** Jobs that catch their errors and count them under another name (`createNotifier`). */
const ALERT_JOBS = {
  'Razorpay sync': 'razorpay-sync',
  'Download cleanup': 'daily',
  'Backup check': 'backup-check',
};

function loadTables() {
  // They create their tables when they are loaded.
  require('../entities/cronRun');
  require('../entities/cronAlert');
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {object} options
 * @param {() => { name: string, cronTime: string, next: number | null }[]} options.jobs The jobs of this process
 * @param {() => number} [options.now]
 * @param {(pid: number) => boolean} [options.isRunning]
 * @param {() => void} [options.ensureTables] Makes sure that both tables are there, before the first answer
 */
function createCronInsights(db, { jobs, now = Date.now, isRunning = require('./isRunning'), ensureTables = loadTables }) {
  let prepared = false;

  function summary() {
    if (!prepared) {
      ensureTables();
      prepared = true;
    }
    const time = now();
    const today = Math.floor(time / DAY);
    const firstDay = today - DAYS + 1;
    const since = slot(firstDay * DAY);
    const dayAgo = slot(time - DAY);
    const alive = aliveCheck(time);
    const read = (row) => readRun(row, alive);

    const counts = db
      .prepare(
        `SELECT job, substr(scheduled_at, 1, 10) AS day, COUNT(*) AS runs, SUM(finished_at IS NOT NULL AND error IS NOT NULL) AS failed
         FROM cron_run WHERE scheduled_at >= ? GROUP BY 1, 2`,
      )
      .all(since);
    // Only a process can tell whether its run is still going, so these are looked at one by one. There are few.
    const interrupted = db
      .prepare('SELECT job, scheduled_at, pid, started_at FROM cron_run WHERE scheduled_at >= ? AND finished_at IS NULL')
      .all(since)
      .filter((row) => !alive(row));
    const lastDay = db
      .prepare(
        'SELECT COUNT(*) AS runs, COALESCE(SUM(finished_at IS NOT NULL AND error IS NOT NULL), 0) AS failed FROM cron_run WHERE scheduled_at >= ?',
      )
      .get(dayAgo);

    const alerts = readAlerts();
    const days = Array.from({ length: DAYS }, (_, index) => new Date((firstDay + index) * DAY).toISOString().slice(0, 10));
    const list = listJobs().map((job) => ({
      ...job,
      description: DESCRIPTIONS[job.name] || null,
      last: lastRun(job.name, read),
      lastSuccess: lastSuccess(job.name),
      counts: {
        runs: sum(counts, job.name, 'runs'),
        failed: sum(counts, job.name, 'failed'),
        interrupted: interrupted.filter((run) => run.job === job.name).length,
      },
      // Each of the last days, today last, for a strip that shows at a glance when it went wrong.
      days: days.map((day) => ({
        day,
        runs: sum(counts, job.name, 'runs', day),
        failed: sum(counts, job.name, 'failed', day),
        interrupted: interrupted.filter((run) => run.job === job.name && run.scheduled_at.startsWith(day)).length,
      })),
      alerts: alerts.filter((alert) => alert.job === job.name).map(({ label, failures }) => ({ label, failures })),
    }));

    return {
      now: time,
      // Cron times are in the time of the server.
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
      jobs: list,
      alerts,
      runs: db.prepare('SELECT * FROM cron_run ORDER BY scheduled_at DESC, job LIMIT ?').all(LATEST).map(read),
      problems: problems(read),
      totals: {
        day: { ...lastDay, interrupted: interrupted.filter((run) => run.scheduled_at >= dayAgo).length },
        month: { runs: sum(counts, null, 'runs'), failed: sum(counts, null, 'failed'), interrupted: interrupted.length },
      },
    };
  }

  /** The jobs of this process, then those that only have runs, such as one that was removed or is switched off here. */
  function listJobs() {
    let scheduled = [];
    try {
      scheduled = jobs().map(({ name, cronTime, next }) => ({ name, scheduled: true, cronTime, next: next ?? null }));
    } catch (error) {
      log.error('Scheduled jobs not listed', { error });
    }
    const names = new Set(scheduled.map(({ name }) => name));
    const past = db
      .prepare('SELECT DISTINCT job FROM cron_run ORDER BY job')
      .pluck()
      .all()
      .filter((name) => !names.has(name))
      .map((name) => ({ name, scheduled: false, cronTime: null, next: null }));
    return [...scheduled, ...past];
  }

  function lastRun(job, read) {
    const row = db.prepare('SELECT * FROM cron_run WHERE job = ? ORDER BY scheduled_at DESC LIMIT 1').get(job);
    return row ? read(row) : null;
  }

  /** The latest runs that failed or were interrupted, of all that are kept. Few runs have no end, so those are read whole. */
  function problems(read) {
    return db
      .prepare('SELECT * FROM cron_run WHERE finished_at IS NULL OR error IS NOT NULL ORDER BY scheduled_at DESC, job LIMIT ?')
      .all(PROBLEMS * 5)
      .map(read)
      .filter(({ status }) => status === 'failed' || status === 'interrupted')
      .slice(0, PROBLEMS);
  }

  /** When the last run without an error ended. */
  function lastSuccess(job) {
    const finished = db
      .prepare('SELECT finished_at FROM cron_run WHERE job = ? AND finished_at IS NOT NULL AND error IS NULL ORDER BY scheduled_at DESC LIMIT 1')
      .pluck()
      .get(job);
    return finished ? timestamp(finished) : null;
  }

  function readAlerts() {
    return db
      .prepare('SELECT label, failures, emailed_at FROM cron_alert WHERE failures > 0 ORDER BY failures DESC, label')
      .all()
      .map(({ label, failures, emailed_at: emailedAt }) => ({
        label: redact(label, 80),
        failures,
        emailedAt: emailedAt || null,
        job: ALERT_JOBS[label] || null,
      }));
  }

  /** Whether the run of a row is still going. Asks about each process once per answer. */
  function aliveCheck(time) {
    const known = new Map();
    return ({ pid, started_at: started }) => {
      if (time - (timestamp(started) ?? 0) >= LONGEST_RUN) return false;
      if (!known.has(pid)) known.set(pid, Boolean(isRunning(pid)));
      return known.get(pid);
    };
  }

  return { summary };
}

/**
 * @returns {{ job: string, at: number, started: number | null, finished: number | null, duration: number | null,
 * status: 'ok' | 'failed' | 'running' | 'interrupted', error: string | null, repeated: boolean }}
 */
function readRun(row, alive) {
  const started = timestamp(row.started_at);
  const finished = timestamp(row.finished_at);
  const ended = finished !== null;
  // The end of a run replaces the error, so only a run that is still open has the mark of a repeated one.
  const repeated = !ended && row.error === REPEATED;
  let status = row.error ? 'failed' : 'ok';
  if (!ended) status = alive(row) ? 'running' : 'interrupted';
  return {
    job: row.job,
    at: timestamp(row.scheduled_at),
    started,
    finished,
    duration: ended && started !== null ? Math.max(0, finished - started) : null,
    status,
    error: ended && row.error ? cleanError(row.error) : null,
    repeated,
  };
}

/** The text of an error, without what only the server should know. */
function cleanError(error) {
  // Decoded first, or a path written as `%2Fhome%2F…` would pass and be decoded by `redact` after it.
  return redact(redact.decode(error).replaceAll(ROOT, '.').replace(OUTSIDE, '[path]'), ERROR_LENGTH);
}

/** A time as `scheduled_at` has it. */
function slot(ms) {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
}

/** Reads `2026-12-25 10:00:00`, which SQLite writes in UTC without saying so, and ISO times. @returns {number | null} ms */
function timestamp(text) {
  if (!text) return null;
  const value = `${text}`.trim().replace(' ', 'T');
  const ms = Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/.test(value) ? value : `${value}Z`);
  return Number.isNaN(ms) ? null : ms;
}

function sum(rows, job, key, day) {
  let total = 0;
  for (const row of rows) if ((job === null || row.job === job) && (!day || row.day === day)) total += row[key] || 0;
  return total;
}

module.exports = { createCronInsights, ALERT_JOBS, DESCRIPTIONS };
