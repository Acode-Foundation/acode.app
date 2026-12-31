const fs = require('node:fs');
const path = require('node:path');
const sqlite3 = require('better-sqlite3');
const log = require('./log')('db');

const dbFile = path.resolve(__dirname, '../../data/db.sqlite3');
/** What the write-ahead log may keep on disk after its rows were copied to the database. */
const WAL_BYTES = 64 * 1024 * 1024;

if (!fs.existsSync(dbFile)) {
  if (!fs.existsSync(path.resolve(__dirname, '../../data'))) {
    fs.mkdirSync(path.resolve(__dirname, '../../data'));
  }
  fs.writeFileSync(dbFile, '');
}

const db = sqlite3(dbFile);

useWal();
// Enable foreign key constraints
db.pragma('foreign_keys = ON');

/**
 * Write-ahead logging: readers in every cluster worker go on while one of them writes. The mode is stored in the file,
 * so this changes it once. A worker of an earlier version that still has the file open switches at its next query.
 * `synchronous` stays FULL, because payments and earnings are in here and a commit must survive a power failure.
 */
function useWal() {
  let mode;
  let error;
  try {
    mode = db.pragma('journal_mode = WAL', { simple: true });
    db.pragma(`journal_size_limit = ${WAL_BYTES}`);
  } catch (failure) {
    // Another process was writing at that moment. SQLite doesn't wait for a change of the mode.
    error = failure;
  }
  // It works as before, and the next worker that starts tries again.
  if (mode !== 'wal') log.warn('Database not in WAL mode', { mode, error });
}

module.exports = db;
