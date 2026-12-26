const Entity = require('./entity');
const db = require('../lib/db');

const table = `CREATE TABLE IF NOT EXISTS user_settings_history (
  user_id INTEGER NOT NULL REFERENCES user(id),
  revision INTEGER NOT NULL,
  dictionary INTEGER NOT NULL,
  content BLOB NOT NULL,
  PRIMARY KEY (user_id, revision)
) WITHOUT ROWID`;

/** Earlier versions of synced settings, to undo a reset or a broken file that was synced. */
class UserSettingsHistory extends Entity {
  MAX_VERSIONS = 20;
  /** Versions replaced sooner are steps of one change, and would push out the ones worth keeping. */
  SETTLED_MS = 10 * 60 * 1000;

  constructor() {
    super(table);
  }

  /**
   * Keeps a version that is about to be replaced. Call it in the transaction that replaces it.
   * @param {number} userId
   * @param {import('./userSettings').StoredSettings} version
   * @param {number} now
   */
  keep(userId, { revision, dictionary, content }, now) {
    if (now - revision < this.SETTLED_MS) return;
    db.prepare('INSERT INTO user_settings_history (user_id, revision, dictionary, content) VALUES (?, ?, ?, ?)').run(
      userId,
      revision,
      dictionary,
      content,
    );
    db.prepare(
      `DELETE FROM user_settings_history WHERE user_id = ? AND revision <=
        (SELECT revision FROM user_settings_history WHERE user_id = ? ORDER BY revision DESC LIMIT 1 OFFSET ?)`,
    ).run(userId, userId, this.MAX_VERSIONS);
  }

  /** @returns {number[]} newest first */
  list(userId) {
    return db.prepare('SELECT revision FROM user_settings_history WHERE user_id = ? ORDER BY revision DESC').pluck().all(userId);
  }

  /** @returns {import('./userSettings').StoredSettings | undefined} */
  find(userId, revision) {
    return db.prepare('SELECT revision, dictionary, content FROM user_settings_history WHERE user_id = ? AND revision = ?').get(userId, revision);
  }
}

module.exports = new UserSettingsHistory();
