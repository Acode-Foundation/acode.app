const Entity = require('./entity');
const db = require('../lib/db');

// Failures in a row per cron job. Shared, because each run may happen in another cluster worker.
const table = `CREATE TABLE IF NOT EXISTS cron_alert (
  label TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  emailed_at INTEGER NOT NULL DEFAULT 0
)`;

class CronAlert extends Entity {
  constructor() {
    super(table);
  }

  /** @returns {number} how many runs have failed in a row, including this one */
  addFailure(label) {
    return db
      .prepare('INSERT INTO cron_alert (label, failures) VALUES (?, 1) ON CONFLICT(label) DO UPDATE SET failures = failures + 1 RETURNING failures')
      .get(label).failures;
  }

  /** @returns {number} how many runs had failed in a row before this success */
  reset(label) {
    return db
      .transaction(() => {
        const failures = db.prepare('SELECT failures FROM cron_alert WHERE label = ?').get(label)?.failures ?? 0;
        if (failures) db.prepare('UPDATE cron_alert SET failures = 0 WHERE label = ?').run(label);
        return failures;
      })
      .immediate();
  }

  /** @returns {boolean} whether an email may be sent now; if so, the next one has to wait for the cooldown */
  claimEmail(label, cooldownMs) {
    const now = Date.now();
    return db.prepare('UPDATE cron_alert SET emailed_at = ? WHERE label = ? AND emailed_at < ?').run(now, label, now - cooldownMs).changes === 1;
  }
}

module.exports = new CronAlert();
