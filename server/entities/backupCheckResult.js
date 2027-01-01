const Entity = require('./entity');
const db = require('../lib/db');
const redact = require('../lib/redact');

// One row per check of the database backup (server/crons/backupCheck.js), for the Backups tab of the admin panel.
const table = `CREATE TABLE IF NOT EXISTS backup_check (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checked_at INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  bytes INTEGER,
  seconds INTEGER,
  error TEXT
)`;

const DAY = 24 * 60 * 60 * 1000;
const MAX_ERROR = 500;
/** Web addresses, such as the one of the bucket. */
const ADDRESS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
/** What is named as the bucket, its endpoint or a key, however it is written. */
const NAMED = /\b(bucket(?: ?name)?|endpoint|region|AWSAccessKeyId|key-?id|access ?key(?: ?id)?)(\W{1,3})[^\s"',]+/gi;
/** Host names, such as the bucket at its provider. File names have one dot. */
const HOST = /\b(?:[a-z0-9-]+\.){2,}[a-z]{2,}\b/gi;
/** The folders of a path, which say where things are on the server. Its last part stays. */
const FOLDERS = /(?<![\w/])~?\/(?:[^\s/'"():]+\/)+/g;
/** The folder of an account, whose last part is the name of the account. */
const ACCOUNT = /(?<![\w/])\/(?:home|Users)\/[^\s/'"():]+(?=[\s'"():]|$)/g;
/** A path without a start, such as the bucket with the folders in it. */
const INSIDE = /(?<![\w/.…])[\w.-]+(?:\/[\w.-]+){2,}/g;

class BackupCheckResult extends Entity {
  /** Older rows are deleted with every new one. */
  KEEP_DAYS = 90;

  constructor() {
    super(table);
  }

  /** @param {{ bytes: number, seconds: number }} result of the restored copy */
  addSuccess({ bytes, seconds }, now = Date.now()) {
    this.#add(now, 1, bytes, seconds, null);
  }

  /** @param {Error | string} error why the copy is not good */
  addFailure(error, now = Date.now()) {
    this.#add(now, 0, null, null, reason(error));
  }

  #add(now, ok, bytes, seconds, error) {
    db.prepare('INSERT INTO backup_check (checked_at, ok, bytes, seconds, error) VALUES (?, ?, ?, ?, ?)').run(now, ok, bytes, seconds, error);
    db.prepare('DELETE FROM backup_check WHERE checked_at < ?').run(now - this.KEEP_DAYS * DAY);
  }
}

/** The reason without secrets, and without the bucket and the folders of the server, which Litestream may name. */
function reason(error) {
  // Decoded first, or a path written as `%2Fhome%2F…` would pass and be decoded by `redact` after it.
  const text = redact
    .decode(error?.message || error || 'Unknown error')
    .replace(ADDRESS, '[address]')
    .replace(NAMED, '$1$2[hidden]')
    .replace(HOST, '[host]')
    .replace(ACCOUNT, '[folder]')
    .replace(FOLDERS, '…/')
    .replace(INSIDE, '[path]');
  return redact(text, MAX_ERROR);
}

module.exports = new BackupCheckResult();
