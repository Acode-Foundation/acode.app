const fs = require('node:fs');
const path = require('node:path');
const redact = require('./redact');

/**
 * The daily test of the database backup for its admin tab: whether it runs, what it found and how large the restored copy
 * was. Days are UTC. It only reads what the checks saved (server/crons/backupCheck.js). Litestream itself, its config and
 * the bucket are never read or sent.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const DAYS = 30;
const LISTED = 30;
/** As the results are kept (`KEEP_DAYS` of the entity). Older ones are only deleted when a new one is saved. */
const KEPT = 90 * DAY;
const JOB = 'backup-check';
/** The label of its notifier, which counts the failures in a row. */
const ALERT = 'Backup check';
const MAX_ERROR = 500;
/** No check takes this long, so the number of an older one belongs to another process by now. */
const LONGEST_CHECK = HOUR;

/**
 * @param {import('better-sqlite3').Database} db
 * @param {object} options
 * @param {() => { name: string, next: number | null }[]} options.jobs The cron jobs of this process
 * @param {string} options.dataDir
 * @param {() => number} [options.now]
 * @param {() => boolean} [options.enabled] Whether this server checks its backup
 * @param {(pid: number) => boolean} [options.isRunning]
 */
function createBackupInsights(
  db,
  { jobs, dataDir, now = Date.now, enabled = () => process.env.BACKUP_CHECK === 'true', isRunning = require('./isRunning') },
) {
  /** A server that never checked its backup has no table for it. */
  const has = (table) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  const check = ({ at, ok, bytes, seconds, error }) => ({
    at,
    ok: ok === 1,
    bytes,
    seconds,
    error: error === null ? null : redact(error, MAX_ERROR),
  });

  function history() {
    if (!has('backup_check')) return { last: null, lastSuccess: null, restored: null, totals: { checks: 0, failed: 0, since: null }, checks: [] };
    const columns = 'checked_at AS at, ok, bytes, seconds, error';
    // Without new checks, such as with `BACKUP_CHECK` off, old rows stay. They are not of the 90 days that the tab names.
    const from = now() - KEPT;
    const checks = db
      .prepare(`SELECT ${columns} FROM backup_check WHERE checked_at >= ? ORDER BY checked_at DESC, id DESC LIMIT ?`)
      .all(from, LISTED)
      .map(check);
    const good = db
      .prepare(`SELECT ${columns} FROM backup_check WHERE ok = 1 AND checked_at >= ? ORDER BY checked_at DESC, id DESC LIMIT 1`)
      .get(from);
    const totals = db
      .prepare('SELECT COUNT(*) AS checks, COALESCE(SUM(ok = 0), 0) AS failed, MIN(checked_at) AS since FROM backup_check WHERE checked_at >= ?')
      .get(from);
    return {
      last: checks[0] ?? null,
      lastSuccess: good?.at ?? null,
      restored: good ? { bytes: good.bytes, seconds: good.seconds } : null,
      totals,
      checks,
    };
  }

  /** The copy of each of the last days, today last. Of several checks on a day, the latest counts. */
  function daily() {
    const today = Math.floor(now() / DAY);
    const first = today - DAYS + 1;
    const rows = has('backup_check')
      ? db.prepare('SELECT checked_at, bytes, seconds FROM backup_check WHERE ok = 1 AND checked_at >= ? ORDER BY checked_at, id').all(first * DAY)
      : [];
    const days = new Map(rows.map(({ checked_at, bytes, seconds }) => [Math.floor(checked_at / DAY), { bytes, seconds }]));
    return Array.from({ length: DAYS }, (_, index) => first + index).map((day) => ({
      day: new Date(day * DAY).toISOString().slice(0, 10),
      bytes: days.get(day)?.bytes ?? null,
      seconds: days.get(day)?.seconds ?? null,
    }));
  }

  /** @returns {number} checks that failed in a row until now */
  function failures() {
    if (!has('cron_alert')) return 0;
    return db.prepare('SELECT failures FROM cron_alert WHERE label = ?').pluck().get(ALERT) ?? 0;
  }

  /** @returns {number | null} since when a check is running, in any worker */
  function running() {
    if (!has('cron_run')) return null;
    const rows = db.prepare('SELECT pid, started_at FROM cron_run WHERE job = ? AND finished_at IS NULL ORDER BY started_at DESC LIMIT 5').all(JOB);
    for (const { pid, started_at } of rows) {
      const started = fromSqlTime(started_at);
      if (now() - started < LONGEST_CHECK && isRunning(pid)) return started;
    }
    return null;
  }

  async function size(name) {
    try {
      return (await fs.promises.stat(path.join(dataDir, name))).size;
    } catch {
      return null;
    }
  }

  async function summary() {
    const [bytes, wal] = await Promise.all([size('db.sqlite3'), size('db.sqlite3-wal')]);
    return {
      enabled: enabled(),
      next: jobs().find(({ name }) => name === JOB)?.next ?? null,
      running: running(),
      ...history(),
      failures: failures(),
      daily: daily(),
      database: { bytes, wal },
    };
  }

  return { summary };
}

/** `CURRENT_TIMESTAMP` of SQLite is UTC, but doesn't say so. @returns {number} ms */
function fromSqlTime(text) {
  return Date.parse(`${String(text).replace(' ', 'T')}Z`);
}

module.exports = { createBackupInsights };
