const Entity = require('./entity');
const db = require('../lib/db');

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
   * @returns {{ started: any } | null} what `onClaim` returned; null when another process has the run
   */
  claim(job, scheduledAt, onClaim) {
    return db
      .transaction(() => {
        const { changes } = db.prepare('INSERT OR IGNORE INTO cron_run (job, scheduled_at, pid) VALUES (?, ?, ?)').run(job, scheduledAt, process.pid);
        return changes === 1 ? { started: onClaim?.() } : null;
      })
      .immediate();
  }

  /** Records the result, and deletes old rows of the job. */
  finish(job, scheduledAt, error = null) {
    db.prepare('UPDATE cron_run SET finished_at = CURRENT_TIMESTAMP, error = ? WHERE job = ? AND scheduled_at = ?').run(error, job, scheduledAt);
    db.prepare(`DELETE FROM cron_run WHERE job = ? AND scheduled_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)`).run(job, `-${this.KEEP_DAYS} days`);
  }
}

module.exports = new CronRun();
