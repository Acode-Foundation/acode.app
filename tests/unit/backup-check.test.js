import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createBackupCheck, MARKER } from '../../server/lib/backupCheck';

let dir;
let file;
let db;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acode-backup-test-'));
  file = path.join(dir, 'db.sqlite3');
  db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
    INSERT INTO schema_version VALUES (25), (26);
    CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE user (id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO user (name) VALUES ('Ann'), ('Ben')`);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** What is left in the folder for temporary files, which must be nothing. */
const leftovers = () => fs.readdirSync(dir).filter((name) => name.startsWith('acode-backup-'));
const check = (restore) => createBackupCheck({ db, file, restore, wait: 0, tmpdir: dir })();
/** A copy of the database as it is at this moment, as a backup that is current gives it. */
const current = (_file, target) => db.backup(target);

it('passes when the restored copy has the row that was just written', async () => {
  const restore = vi.fn(current);
  const result = await check(restore);
  expect(result.bytes).toBeGreaterThan(0);
  expect(restore).toHaveBeenCalledWith(file, expect.stringMatching(/acode-backup-.+restored\.sqlite3$/));
  expect(db.prepare('SELECT value FROM app_config WHERE key = ?').pluck().get(MARKER)).toMatch(/^\d{4}-\d\d-\d\dT.+ [0-9a-f-]{36}$/);
  expect(leftovers()).toEqual([]);

  // Every check writes its own row, so yesterday's success proves nothing today.
  await check(restore);
  expect(db.prepare('SELECT COUNT(*) FROM app_config').pluck().get()).toBe(1);
});

it('fails when the backup stopped getting changes, and says since when', async () => {
  const never = path.join(dir, 'never.sqlite3');
  await db.backup(never);
  const stale = (_file, target) => fs.promises.copyFile(never, target);
  await expect(check(stale)).rejects.toThrow(
    'The backup is behind: a change of 0 seconds ago is not in it, and it has no change that was ever checked',
  );

  // It worked once, and then no more.
  await check(current);
  const checkedAt = db.prepare('SELECT value FROM app_config WHERE key = ?').pluck().get(MARKER).slice(0, 19);
  const old = path.join(dir, 'old.sqlite3');
  await db.backup(old);
  await expect(check((_file, target) => fs.promises.copyFile(old, target))).rejects.toThrow(`its last change that was checked is from ${checkedAt}Z`);
  expect(leftovers()).toEqual([]);
});

it('fails when the restored file is damaged, empty or of an older schema', async () => {
  const damaged = async (_file, target) => {
    await db.backup(target);
    const bytes = fs.readFileSync(target);
    // In the middle of a table, not in the header.
    bytes.fill(0xff, 4096 + 8, 4096 + 600);
    fs.writeFileSync(target, bytes);
  };
  await expect(check(damaged)).rejects.toThrow(/The restored database (is damaged|can't be read)/);
  await expect(check((_file, target) => fs.promises.writeFile(target, 'not a database'))).rejects.toThrow("The restored database can't be read");
  await expect(check(async () => {})).rejects.toThrow("The restored database can't be read");

  const older = async (_file, target) => {
    await db.backup(target);
    const copy = new Database(target);
    copy.exec('DELETE FROM schema_version WHERE version = 26');
    copy.close();
  };
  await expect(check(older)).rejects.toThrow('The restored database has schema version 25, and this one has 26');
  expect(leftovers()).toEqual([]);
});

it('passes on the reason when Litestream can’t restore, or is not installed', async () => {
  await expect(check(() => Promise.reject(new Error('Litestream could not restore the database: no snapshots')))).rejects.toThrow('no snapshots');
  expect(leftovers()).toEqual([]);

  vi.stubEnv('LITESTREAM_BIN', path.join(dir, 'missing-litestream'));
  try {
    await expect(createBackupCheck({ db, file, wait: 0, tmpdir: dir })()).rejects.toThrow(/missing-litestream is not installed/);
  } finally {
    vi.unstubAllEnvs();
  }

  // What the program printed last is the reason.
  const fake = path.join(dir, 'fake-litestream');
  fs.writeFileSync(fake, '#!/bin/sh\necho "restoring $3" >&2\necho "cannot fetch: access denied" >&2\nexit 1\n', { mode: 0o755 });
  vi.stubEnv('LITESTREAM_BIN', fake);
  try {
    await expect(createBackupCheck({ db, file, wait: 0, tmpdir: dir })()).rejects.toThrow(
      'Litestream could not restore the database: cannot fetch: access denied',
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it('removes what a check that was stopped left behind, but not the folder of one that is running', async () => {
  const old = path.join(dir, 'acode-backup-stopped');
  const running = path.join(dir, 'acode-backup-running');
  const other = path.join(dir, 'something-else');
  for (const folder of [old, running, other]) {
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'restored.sqlite3'), 'x');
  }
  const twoHoursAgo = Date.now() / 1000 - 2 * 60 * 60;
  for (const folder of [old, other]) fs.utimesSync(folder, twoHoursAgo, twoHoursAgo);

  await check(current);
  expect(fs.existsSync(old)).toBe(false);
  expect(fs.existsSync(running)).toBe(true);
  expect(fs.existsSync(other)).toBe(true);
});

it('asks Litestream for the database by its path, into a file that does not exist yet', async () => {
  const fake = path.join(dir, 'fake-litestream');
  const calls = path.join(dir, 'calls.txt');
  fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> "${calls}"\n[ -e "$3" ] && exit 3\ncp "${path.join(dir, 'snapshot.sqlite3')}" "$3"\n`, {
    mode: 0o755,
  });
  vi.stubEnv('LITESTREAM_BIN', fake);
  try {
    const run = createBackupCheck({ db, file, wait: 50, tmpdir: dir })();
    // The copy is made after the row was written, as Litestream does within a second.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await db.backup(path.join(dir, 'snapshot.sqlite3'));
    await run;
  } finally {
    vi.unstubAllEnvs();
  }
  expect(fs.readFileSync(calls, 'utf8')).toMatch(new RegExp(`^restore -o \\S+restored\\.sqlite3 ${file}\\n$`));
});
