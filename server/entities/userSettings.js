const Entity = require('./entity');
const db = require('../lib/db');
const UserSettingsHistory = require('./userSettingsHistory');
const { NotProError } = require('../lib/settingsDocument');

// `content` is compressed, see lib/settingsCodec.js. It comes last, so that reading the revision doesn't load it.
// It is null once the settings are deleted: the row stays to keep the revision.
const table = `CREATE TABLE IF NOT EXISTS user_settings (
  user_id INTEGER PRIMARY KEY REFERENCES user(id),
  revision INTEGER NOT NULL,
  dictionary INTEGER NOT NULL,
  content BLOB
)`;

/**
 * @typedef {object} StoredSettings
 * @property {number} revision when it was saved, in milliseconds, but always higher than the one before, also after a
 * deletion or a change of the clock. So a device can't take new settings for the ones it knew.
 * @property {number} dictionary
 * @property {Buffer | null} content null if the settings were deleted
 */

class UserSettings extends Entity {
  constructor() {
    super(table);
  }

  /** @returns {number} 0 if nothing was ever stored */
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
      // The account was checked before the body arrived, and may have been deleted since.
      if (!db.prepare('SELECT 1 FROM user WHERE id = ? AND acode_pro = 1').get(userId)) throw new NotProError();
      if (this.getRevision(userId) !== (previous?.revision ?? 0)) return null;
      const revision = nextRevision(previous, now);
      if (previous?.content) UserSettingsHistory.keep(userId, previous, now);
      db.prepare(
        `INSERT INTO user_settings (user_id, revision, dictionary, content) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET revision = excluded.revision, dictionary = excluded.dictionary, content = excluded.content`,
      ).run(userId, revision, dictionary, content);
      return revision;
    });
    return save.immediate();
  }

  /** Deletes the settings and their earlier versions. Only the revision stays, for devices that still know the old ones. */
  erase(userId) {
    const erase = db.transaction(() => {
      db.prepare('DELETE FROM user_settings_history WHERE user_id = ?').run(userId);
      const previous = this.find(userId);
      if (!previous?.content) return;
      db.prepare('UPDATE user_settings SET revision = ?, content = NULL WHERE user_id = ?').run(nextRevision(previous, Date.now()), userId);
    });
    erase.immediate();
  }
}

function nextRevision(previous, now) {
  return Math.max(now, (previous?.revision ?? 0) + 1);
}

module.exports = new UserSettings();
