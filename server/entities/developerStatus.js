const Entity = require('./entity');
const db = require('../lib/db');
// Loaded for their tables.
require('./user');
require('./plugin');

// Who may publish plugins, and how. Rows are only added: the newest one of a developer counts, and the older ones are the
// history of who changed it, when and why. Developers without a row are normal.
const table = `CREATE TABLE IF NOT EXISTS developer_status (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('normal', 'limited', 'suspended')),
  reason TEXT NOT NULL,
  changed_by INTEGER NOT NULL,
  created_at TIMESTAMP DEFAULT (current_timestamp),
  FOREIGN KEY (user_id) REFERENCES user(id),
  FOREIGN KEY (changed_by) REFERENCES user(id)
);

CREATE INDEX IF NOT EXISTS idx_developer_status_user ON developer_status (user_id, id)`;

/** @typedef {'normal' | 'limited' | 'suspended'} Status */
/** @typedef {{ httpStatus: number, error: string, code: string }} Refusal `code` is for tools such as the publish Action */

class DeveloperStatus extends Entity {
  ID = 'id';
  USER_ID = 'user_id';
  STATUS = 'status';
  REASON = 'reason';
  CHANGED_BY = 'changed_by';
  CREATED_AT = 'created_at';

  NORMAL = 'normal';
  /** Every update waits for a review. */
  LIMITED = 'limited';
  /** No new plugins and no updates. What is published stays. */
  SUSPENDED = 'suspended';
  STATUSES = [this.NORMAL, this.LIMITED, this.SUSPENDED];

  /** How many plugins of one developer may wait for their approval at the same time. */
  PENDING_LIMITS = { [this.NORMAL]: 5, [this.LIMITED]: 1 };
  REASON_MAX_LENGTH = 500;

  constructor() {
    super(table);
  }

  /**
   * @param {number} userId
   * @returns {{ status: Status, reason: string | null }}
   */
  current(userId) {
    const row = db.prepare('SELECT status, reason FROM developer_status WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId);
    return row || { status: this.NORMAL, reason: null };
  }

  /**
   * The newest change of each of these users, for the admin panel.
   * @param {number[]} userIds
   * @returns {Map<number, { user_id: number, status: Status, reason: string, created_at: string, changed_by_name: string | null }>}
   */
  latestOf(userIds) {
    if (!userIds.length) return new Map();
    const rows = db
      .prepare(
        `SELECT d.user_id, d.status, d.reason, d.created_at, a.name AS changed_by_name
         FROM developer_status d LEFT JOIN user a ON a.id = d.changed_by
         WHERE d.id IN (SELECT MAX(id) FROM developer_status WHERE user_id IN (${userIds.map(() => '?').join(', ')}) GROUP BY user_id)`,
      )
      .all(...userIds);
    return new Map(rows.map((row) => [row.user_id, row]));
  }

  /** @returns {number[]} ids of the developers who are limited or suspended now */
  restrictedIds() {
    return db
      .prepare('SELECT user_id FROM developer_status WHERE id IN (SELECT MAX(id) FROM developer_status GROUP BY user_id) AND status != ?')
      .pluck()
      .all(this.NORMAL);
  }

  /**
   * @param {{ userId: number, status: Status, reason: string, changedBy: number }} change
   */
  change({ userId, status, reason, changedBy }) {
    db.prepare('INSERT INTO developer_status (user_id, status, reason, changed_by) VALUES (?, ?, ?, ?)').run(userId, status, reason, changedBy);
  }

  /**
   * Why the developer can't upload anything, or null.
   * @param {number} userId
   * @returns {Refusal | null}
   */
  suspension(userId) {
    const { status, reason } = this.current(userId);
    if (status !== this.SUSPENDED) return null;
    return { httpStatus: 403, code: 'publishing_suspended', error: `Your account can't publish plugins or updates. Reason: ${reason}` };
  }

  /**
   * Why a change of a public plugin can't go live without a review, or null.
   * @param {number} userId
   * @returns {Refusal | null}
   */
  unreviewedChange(userId) {
    if (this.current(userId).status !== this.LIMITED) return this.suspension(userId);
    return {
      httpStatus: 409,
      code: 'review_required',
      error: 'Every update of your plugins needs a review, also when only the details change. Raise the version to submit one.',
    };
  }

  /**
   * Why the developer can't give a plugin to another account, or null. Its updates would no longer wait for a review there.
   * @param {number} userId
   * @returns {Refusal | null}
   */
  transferRefusal(userId) {
    const { status, reason } = this.current(userId);
    if (status === this.NORMAL) return null;
    return { httpStatus: 403, code: 'transfer_restricted', error: `Your account can't transfer plugins. Reason: ${reason}` };
  }

  /**
   * Why no more plugins of the developer can wait for an approval, or null. Admins have no limit.
   * @param {number} userId
   * @param {string} pluginId the uploaded plugin, which isn't counted
   * @returns {Refusal | null}
   */
  pendingLimit(userId, pluginId) {
    const user = db.prepare('SELECT role FROM user WHERE id = ?').get(userId);
    if (user?.role === 'admin') return null;
    const limit = this.PENDING_LIMITS[this.current(userId).status];
    // A suspension has its own message.
    if (limit === undefined) return null;
    // Status 0 is pending, see the plugin entity.
    const { count } = db.prepare('SELECT COUNT(*) AS count FROM plugin WHERE user_id = ? AND status = 0 AND id != ?').get(userId, pluginId);
    if (count < limit) return null;
    return {
      httpStatus: 409,
      code: 'pending_limit',
      error: `You can have ${limit === 1 ? 'one plugin' : `${limit} plugins`} waiting for approval at a time. Try again once ${
        count === 1 ? 'it has' : 'one of yours has'
      } been reviewed, or delete one you don't need.`,
    };
  }
}

module.exports = new DeveloperStatus();
