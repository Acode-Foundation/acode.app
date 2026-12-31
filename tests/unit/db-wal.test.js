import { execFileSync } from 'node:child_process';
import path from 'node:path';
import Database from 'better-sqlite3';

const serverCopy = require('./fixtures/serverCopy.cjs');

let copy;
let file;

beforeEach(() => {
  copy = serverCopy();
  file = path.join(copy.root, 'data/db.sqlite3');
});

afterEach(() => copy.remove());

/** Opens the database as a worker does, in a process of its own, and prints what `script` returns. */
function worker(script) {
  const code = `const db = require('./server/lib/db'); process.stdout.write('\\n' + JSON.stringify((${script})(db)))`;
  // The last line, because a warning of the log is printed too.
  return JSON.parse(execFileSync(process.execPath, ['-e', code], { cwd: copy.root, encoding: 'utf8' }).split('\n').pop());
}

const journalMode = (db) => db.pragma('journal_mode', { simple: true });

/**
 * Read after a write: a connection takes what the file says with its first statement, and better-sqlite3 is built to
 * lower `synchronous` to NORMAL for a file in WAL mode, which no longer syncs a commit to disk.
 */
const SETTINGS = `(db) => {
  db.exec('CREATE TABLE IF NOT EXISTS probe (id INTEGER)');
  db.prepare('INSERT INTO probe VALUES (1)').run();
  return {
    mode: db.pragma('journal_mode', { simple: true }),
    keys: db.pragma('foreign_keys', { simple: true }),
    sync: db.pragma('synchronous', { simple: true }),
    limit: db.pragma('journal_size_limit', { simple: true }),
  };
}`;
// 2 is FULL.
const DURABLE = { keys: 1, sync: 2, limit: 64 * 1024 * 1024 };

it('creates the database in WAL mode, with foreign keys and durable commits', () => {
  expect(worker(SETTINGS)).toEqual({ mode: 'wal', ...DURABLE });
  // The next worker finds the file in WAL mode already.
  expect(worker(SETTINGS)).toEqual({ mode: 'wal', ...DURABLE });
});

it('switches a database of an earlier version, also while a worker of that version has it open', () => {
  const old = new Database(file);
  try {
    old.exec('CREATE TABLE note (text TEXT)');
    old.prepare('INSERT INTO note VALUES (?)').run('before');
    expect(journalMode(old)).toBe('delete');

    expect(worker(`(db) => db.prepare('SELECT text FROM note').pluck().all()`)).toEqual(['before']);
    // The mode is stored in the file.
    const fresh = new Database(file, { readonly: true });
    expect(journalMode(fresh)).toBe('wal');
    fresh.close();

    // The old connection goes on, and both see what the other writes.
    old.prepare('INSERT INTO note VALUES (?)').run('after');
    expect(
      worker(`(db) => { db.prepare('INSERT INTO note VALUES (?)').run('new'); return db.prepare('SELECT text FROM note').pluck().all(); }`),
    ).toEqual(['before', 'after', 'new']);
    expect(old.prepare('SELECT COUNT(*) FROM note').pluck().get()).toBe(3);
    expect(worker(SETTINGS)).toEqual({ mode: 'wal', ...DURABLE });
  } finally {
    old.close();
  }
});

it('starts in the old mode while another process writes, and switches at the next start', () => {
  const old = new Database(file);
  try {
    old.exec('CREATE TABLE note (text TEXT)');
    old.exec('BEGIN IMMEDIATE');
    // SQLite refuses at once, and the worker goes on without WAL.
    expect(worker(journalMode.toString())).toBe('delete');
    old.exec('COMMIT');
    expect(worker(SETTINGS)).toEqual({ mode: 'wal', ...DURABLE });
  } finally {
    old.close();
  }
});
