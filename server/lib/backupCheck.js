const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

/** The row in `app_config` that each check writes and then looks for in the copy. */
const MARKER = 'backup-check';
/** Litestream sends changes within seconds, so a copy that is a minute behind is not slow, it is broken. */
const SYNC_WAIT_MS = 60_000;
const RESTORE_MS = 10 * 60_000;
const VERIFY_MS = 5 * 60_000;
/** Every check restores into a folder with this name and removes it, unless its process is ended first, such as by a deploy. */
const FOLDER = 'acode-backup-';
/** No check takes this long, so a folder of this age was left behind. */
const LEFT_BEHIND_MS = 60 * 60_000;

/**
 * Proves that the database can be restored from the copy that Litestream keeps in the bucket (docs/backups.md), and that
 * the copy is current: it writes a row, restores the copy to a temporary file and looks for that row in it. A backup that
 * nobody restores is only a hope.
 * @param {object} options
 * @param {import('better-sqlite3').Database} options.db the database that is backed up
 * @param {string} options.file its path, as the config of Litestream has it
 * @param {(file: string, target: string) => Promise<void>} [options.restore]
 * @param {(file: string, expected: object) => Promise<string | null>} [options.inspect] says what is wrong with the copy
 * @param {number} [options.wait] how long the row may take to reach the bucket
 * @param {string} [options.tmpdir]
 * @returns {() => Promise<{ bytes: number, seconds: number }>} throws with the reason if the copy is not good
 */
function createBackupCheck({ db, file, restore = litestreamRestore, inspect = verifyApart, wait = SYNC_WAIT_MS, tmpdir = os.tmpdir() }) {
  return async function check() {
    await removeLeftBehind(tmpdir);
    const marker = `${new Date().toISOString()} ${crypto.randomUUID()}`;
    db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(MARKER, marker);
    const version = db.prepare('SELECT MAX(version) FROM schema_version').pluck().get();
    await new Promise((resolve) => setTimeout(resolve, wait));

    const folder = await fs.promises.mkdtemp(path.join(tmpdir, FOLDER));
    const copy = path.join(folder, 'restored.sqlite3');
    const startedAt = Date.now();
    try {
      await restore(file, copy);
      const problem = await inspect(copy, { marker, version, wait });
      if (problem) throw new Error(problem);
      return { bytes: fs.statSync(copy).size, seconds: Math.max(1, Math.round((Date.now() - startedAt) / 1000)) };
    } finally {
      await fs.promises.rm(folder, { recursive: true, force: true });
    }
  };
}

/** A restored database is as large as the real one, so a folder that a stopped check left must not stay for good. */
async function removeLeftBehind(tmpdir, now = Date.now()) {
  const names = await fs.promises.readdir(tmpdir).catch(() => []);
  for (const name of names) {
    if (!name.startsWith(FOLDER)) continue;
    const folder = path.join(tmpdir, name);
    const made = await fs.promises.stat(folder).then(
      (stats) => stats.mtimeMs,
      () => now,
    );
    if (now - made > LEFT_BEHIND_MS) await fs.promises.rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Runs `verify` in a process of its own. It reads the whole file, and SQLite does that in one step: in the worker, no
 * request would be answered meanwhile, for longer with every month that the database grows.
 * @returns {Promise<string | null>}
 */
function verifyApart(file, expected) {
  return new Promise((resolve) => {
    execFile(process.execPath, [__filename, file, JSON.stringify(expected)], { timeout: VERIFY_MS }, (error, stdout) => {
      if (error) return resolve(`The restored database could not be checked: ${error.killed ? 'it took too long' : error.message}`);
      try {
        resolve(JSON.parse(stdout).problem);
      } catch {
        resolve('The restored database could not be checked: no answer');
      }
    });
  });
}

/**
 * Two checks can run at the same time, such as the one that is repeated after a deploy and the daily one, and both write
 * the same row. The time that a marker starts with tells them apart: a copy with a later one has what this check wrote
 * and more, so it is not behind.
 */
const TIME_LENGTH = new Date(0).toISOString().length;
const isLater = (found, marker) => typeof found === 'string' && found.slice(0, TIME_LENGTH) > marker.slice(0, TIME_LENGTH);

/** @returns {string | null} what is wrong with the restored file */
function verify(file, { marker, version, wait }) {
  let copy;
  try {
    // Not read-only, which can't open a database that still has a write-ahead log.
    copy = new Database(file, { fileMustExist: true });
    const damage = copy.pragma('quick_check', { simple: true });
    if (damage !== 'ok') return `The restored database is damaged: ${damage}`;
    const restored = copy.prepare('SELECT MAX(version) FROM schema_version').pluck().get();
    if (restored < version) return `The restored database has schema version ${restored}, and this one has ${version}`;
    const found = copy.prepare('SELECT value FROM app_config WHERE key = ?').pluck().get(MARKER);
    if (found === marker || isLater(found, marker)) return null;
    const last = found ? `its last change that was checked is from ${found.slice(0, 19)}Z` : 'it has no change that was ever checked';
    return `The backup is behind: a change of ${Math.round(wait / 1000)} seconds ago is not in it, and ${last}`;
  } catch (error) {
    return `The restored database can't be read: ${error.message}`;
  } finally {
    copy?.close();
  }
}

/** The config is found through `LITESTREAM_CONFIG`, which this process has from `.env`. */
function litestreamRestore(file, target) {
  const bin = process.env.LITESTREAM_BIN || 'litestream';
  return new Promise((resolve, reject) => {
    execFile(bin, ['restore', '-o', target, file], { timeout: RESTORE_MS, maxBuffer: 1024 * 1024 }, (error, _stdout, stderr) => {
      if (!error) return resolve();
      let reason = stderr.trim().split('\n').pop() || error.message;
      if (error.code === 'ENOENT') reason = `${bin} is not installed`;
      // Node ended it, and the output says nothing about that.
      else if (error.killed) reason = `it took longer than ${RESTORE_MS / 60_000} minutes`;
      reject(new Error(`Litestream could not restore the database: ${reason}`));
    });
  });
}

// `verifyApart` runs this file.
if (require.main === module) {
  const [file, expected] = process.argv.slice(2);
  process.stdout.write(JSON.stringify({ problem: verify(file, JSON.parse(expected)) }));
}

module.exports = { createBackupCheck, verify, removeLeftBehind, MARKER };
