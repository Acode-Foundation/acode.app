const Entity = require('./entity');
const db = require('../lib/db');

// A transfer the owner asked for and the new owner has not answered yet. Ownership moves only when the
// new owner accepts; the move itself is then recorded in plugin_transfer. At most one request per plugin
// is pending, which the partial unique index enforces.
const table = `CREATE TABLE IF NOT EXISTS plugin_transfer_request (
  id INTEGER PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  plugin_name TEXT,
  from_user_id INTEGER NOT NULL,
  to_user_id INTEGER NOT NULL,
  agreement_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMP DEFAULT (current_timestamp),
  expires_at TIMESTAMP NOT NULL,
  responded_at TIMESTAMP,
  FOREIGN KEY (from_user_id) REFERENCES user(id),
  FOREIGN KEY (to_user_id) REFERENCES user(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_plugin_transfer_request_pending ON plugin_transfer_request (plugin_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_plugin_transfer_request_from ON plugin_transfer_request (from_user_id, status);
CREATE INDEX IF NOT EXISTS idx_plugin_transfer_request_to ON plugin_transfer_request (to_user_id, status)`;

class PluginTransferRequest extends Entity {
  ID = 'id';
  PLUGIN_ID = 'plugin_id';
  PLUGIN_NAME = 'plugin_name';
  FROM_USER_ID = 'from_user_id';
  TO_USER_ID = 'to_user_id';
  AGREEMENT_VERSION = 'agreement_version';
  STATUS = 'status';
  CREATED_AT = 'created_at';
  EXPIRES_AT = 'expires_at';
  RESPONDED_AT = 'responded_at';

  STATUS_PENDING = 'pending';
  STATUS_ACCEPTED = 'accepted';
  STATUS_DECLINED = 'declined';
  STATUS_CANCELLED = 'cancelled';
  /** Not answered in time; set by the daily cleanup or when the next request for the plugin is made. */
  STATUS_EXPIRED = 'expired';

  /** Requests one owner may send in a day, cancelled ones included, so the form can't be used to probe or spam. */
  DAILY_LIMIT = 5;
  /** After a decline, the same owner can't ask the same account again for this long. */
  DECLINE_COOLDOWN = '-7 days';

  /** How long the new owner has to accept, as an SQLite date modifier. */
  EXPIRES_IN = '+7 days';
  EXPIRES_IN_DAYS = 7;

  constructor() {
    super(table);
  }

  /**
   * Marks unanswered requests that ran out as expired. Readers still check `expires_at`, since this runs daily.
   * @returns {number} how many were expired
   */
  expireOld() {
    return db
      .prepare(`UPDATE ${this.table} SET status = ?, responded_at = current_timestamp WHERE status = ? AND expires_at <= datetime('now')`)
      .run(this.STATUS_EXPIRED, this.STATUS_PENDING).changes;
  }
}

module.exports = new PluginTransferRequest();
