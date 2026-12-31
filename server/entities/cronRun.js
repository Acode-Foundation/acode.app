const Entity = require('./entity');
const db = require('../lib/db');
const isRunning = require('../lib/isRunning');

// One row per job and scheduled time. Every cluster worker schedules every job, and the one that adds the row runs it.
const table = `CREATE TABLE IF NOT EXISTS cron_run (
  job TEXT NOT NULL,
  scheduled_at TEXT NOT NULL,
  pid INTEGER NOT NULL,
  started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  finished_at TIMESTAMP,
  error TEXT,
  PRIMARY KEY (job, scheduled_at)
) WITHOUT ROWID`;

class CronRun extends Entity {
  /** Older rows are only history. Far longer than a worker can be late for a run. */
  KEEP_DAYS = 90;

  constructor() {
    super(table);
  }

  /**
   * @param {string} job
   * @param {string} scheduledAt UTC, ISO 8601
   * @param {() => any} [onClaim] runs in the same transaction, only when this process got the run
   * @param {boolean} [repeat] also takes a run whose process stopped before the end, but only once, because it may be what
   * stopped it
   * @returns {{ started: any } | null} what `onClaim` returned; null when another process has the run
   */
  claim(job, scheduledAt, onClaim, repeat = false) {
    return db
      .transaction(() => {
        const { changes } = db.prepare('INSERT OR IGNORE INTO cron_run (job, scheduled_at, pid) VALUES (?, ?, ?)').run(job, scheduledAt, process.pid);
        return changes === 1 || (repeat && this.#takeOver(job, scheduledAt)) ? { started: onClaim?.() } : null;
      })
      .immediate();
  }

  #takeOver(job, scheduledAt) {
    const run = db
      .prepare('SELECT pid FROM cron_run WHERE job = ? AND scheduled_at = ? AND finished_at IS NULL AND error IS NULL')
      .get(job, scheduledAt);
    if (!run || isRunning(run.pid)) return false;
    // The error stays if this one is interrupted, too.
    db.prepare("UPDATE cron_run SET pid = ?, started_at = CURRENT_TIMESTAMP, error = 'Interrupted before' WHERE job = ? AND scheduled_at = ?").run(
      process.pid,
      job,
      scheduledAt,
    );
    return true;
  }

  /** Records the result, and deletes old rows of the job. */
  finish(job, scheduledAt, error = null) {
    db.prepare('UPDATE cron_run SET finished_at = CURRENT_TIMESTAMP, error = ? WHERE job = ? AND scheduled_at = ?').run(error, job, scheduledAt);
    db.prepare(`DELETE FROM cron_run WHERE job = ? AND scheduled_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)`).run(job, `-${this.KEEP_DAYS} days`);
  }
}

module.exports = new CronRun();
