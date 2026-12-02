const Entity = require('./entity');
const db = require('../lib/db');

// A transfer request refused because no other active account has the address. Counted per owner, so the
// transfer form can't be used to find out which emails have Acode accounts. Kept for one day.
const table = `CREATE TABLE IF NOT EXISTS plugin_transfer_refusal (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at TIMESTAMP DEFAULT (current_timestamp),
  FOREIGN KEY (user_id) REFERENCES user(id)
);

CREATE INDEX IF NOT EXISTS idx_plugin_transfer_refusal_user ON plugin_transfer_refusal (user_id, created_at)`;

class PluginTransferRefusal extends Entity {
  ID = 'id';
  USER_ID = 'user_id';
  CREATED_AT = 'created_at';

  /** Refused addresses one owner may try in the window, enough for a few typos. */
  LIMIT = 10;
  /** How long a refusal counts. */
  WINDOW_HOURS = 24;
  /** The same window as an SQLite date modifier. */
  WINDOW = `-${this.WINDOW_HOURS} hours`;

  constructor() {
    super(table);
  }

  /**
   * When the owner may try another address, or null if they may now.
   * @param {number} userId
   * @returns {string|null} UTC 'YYYY-MM-DD HH:MM:SS'
   */
  blockedUntil(userId) {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count, datetime(MIN(created_at), '+${this.WINDOW_HOURS} hours') AS until
         FROM plugin_transfer_refusal WHERE user_id = ? AND created_at > datetime('now', ?)`,
      )
      .get(userId, this.WINDOW);
    return row.count >= this.LIMIT ? row.until : null;
  }

  /** @param {number} userId */
  record(userId) {
    db.prepare('INSERT INTO plugin_transfer_refusal (user_id) VALUES (?)').run(userId);
  }

  /** Deletes refusals that no longer count. @returns {number} how many were deleted */
  deleteOld() {
    return db.prepare(`DELETE FROM plugin_transfer_refusal WHERE created_at <= datetime('now', ?)`).run(this.WINDOW).changes;
  }
}

module.exports = new PluginTransferRefusal();
