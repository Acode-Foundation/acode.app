const Entity = require('./entity');
const db = require('../lib/db');
const UserSettingsHistory = require('./userSettingsHistory');

// `content` is compressed, see lib/settingsCodec.js. It comes last, so that reading the revision doesn't load it.
const table = `CREATE TABLE IF NOT EXISTS user_settings (
  user_id INTEGER PRIMARY KEY REFERENCES user(id),
  revision INTEGER NOT NULL,
  dictionary INTEGER NOT NULL,
  content BLOB NOT NULL
)`;

/**
 * @typedef {object} StoredSettings
 * @property {number} revision when it was saved, in milliseconds, but always higher than the one before. Revisions are
 * not reused after a deletion, so a device can't take new settings for the ones it knew.
 * @property {number} dictionary
 * @property {Buffer} content
 */

class UserSettings extends Entity {
  constructor() {
    super(table);
  }

  /** @returns {number} 0 if nothing is stored */
  getRevision(userId) {
    return db.prepare('SELECT revision FROM user_settings WHERE user_id = ?').get(userId)?.revision ?? 0;
  }

  /** @returns {StoredSettings | undefined} */
  find(userId) {
    return db.prepare('SELECT revision, dictionary, content FROM user_settings WHERE user_id = ?').get(userId);
  }

  /**
   * Saves new content only if nothing else was saved since `previous` was read, also by other cluster workers.
   * @param {number} userId
   * @param {StoredSettings | undefined} previous
   * @param {{ dictionary: number, content: Buffer }} next
   * @returns {number | null} the new revision, or null if the settings have changed meanwhile
   */
  replace(userId, previous, { dictionary, content }) {
    const now = Date.now();
    const save = db.transaction(() => {
      if (this.getRevision(userId) !== (previous?.revision ?? 0)) return null;
      const revision = Math.max(now, (previous?.revision ?? 0) + 1);
      if (previous) UserSettingsHistory.keep(userId, previous, now);
      db.prepare(
        `INSERT INTO user_settings (user_id, revision, dictionary, content) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET revision = excluded.revision, dictionary = excluded.dictionary, content = excluded.content`,
      ).run(userId, revision, dictionary, content);
      return revision;
    });
    return save.immediate();
  }

  /** Deletes the settings and their earlier versions. */
  erase(userId) {
    db.transaction(() => {
      db.prepare('DELETE FROM user_settings_history WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM user_settings WHERE user_id = ?').run(userId);
    }).immediate();
  }
}

module.exports = new UserSettings();
