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

// Payments and earnings are in here, so a commit is synced to disk and survives a power failure. It must be said:
// better-sqlite3 is built to lower this to NORMAL for a database in WAL mode, which syncs only now and then.
db.pragma('synchronous = FULL');
useWal();
// Of this connection, also if another worker was the one to switch.
db.pragma(`journal_size_limit = ${WAL_BYTES}`);
// Enable foreign key constraints
db.pragma('foreign_keys = ON');

/**
 * Write-ahead logging: readers in every cluster worker go on while one of them writes. The mode is stored in the file,
 * so this changes it once. A worker of an earlier version that still has the file open switches at its next query,
 * and syncs its commits only now and then until it is replaced.
 */
function useWal() {
  let mode;
  let error;
  try {
    mode = db.pragma('journal_mode = WAL', { simple: true });
  } catch (failure) {
    // Another process was writing at that moment. SQLite doesn't wait for a change of the mode.
    error = failure;
  }
  // It works as before, and the next worker that starts tries again.
  if (mode !== 'wal') log.warn('Database not in WAL mode', { mode, error });
}

module.exports = db;
