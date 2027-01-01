const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createBackupInsights } = require('../../server/lib/adminBackups');

const NOW = Date.parse('2026-12-25T10:00:30Z');
const HOUR = 3600000;
const DAY = 24 * HOUR;
const SERVER = path.join(process.cwd(), 'server');
let db;
let dir;

beforeEach(() => {
  db = new Database(':memory:');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acode-admin-backups-'));
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Loads a file of the server with the database in memory, and with `stubs` in place of what it requires. */
function load(file, stubs = {}) {
  const target = path.join(SERVER, file);
  const entities = ['entity', 'backupCheckResult'].map((name) => require.resolve(`../../server/entities/${name}`));
  const fresh = [target, ...entities];
  for (const name of fresh) delete require.cache[name];
  const originalLoad = Module._load;
  Module._load = function replace(request, parent, isMain) {
    if (fresh.includes(parent?.filename)) {
      if (request === '../lib/db') return db;
      if (request in stubs) return stubs[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(target);
  } finally {
    Module._load = originalLoad;
    for (const name of fresh) delete require.cache[name];
  }
}

const insights = (options = {}) => createBackupInsights(db, { jobs: () => [], dataDir: dir, now: () => NOW, enabled: () => true, ...options });
const rows = () => db.prepare('SELECT checked_at, ok, bytes, seconds, error FROM backup_check ORDER BY id').all();

describe('results of the backup check', () => {
  it('saves what a check found, and deletes results older than 90 days', () => {
    const results = load('entities/backupCheckResult.js');
    results.addSuccess({ bytes: 100, seconds: 3 }, NOW - 91 * DAY);
    results.addFailure(new Error('The backup is behind'), NOW - 89 * DAY);
    results.addSuccess({ bytes: 5000, seconds: 7 }, NOW);
    expect(rows()).toEqual([
      { checked_at: NOW - 89 * DAY, ok: 0, bytes: null, seconds: null, error: 'The backup is behind' },
      { checked_at: NOW, ok: 1, bytes: 5000, seconds: 7, error: null },
    ]);
  });

  it('keeps secrets, the bucket and the folders of the server out of the reason', () => {
    const results = load('entities/backupCheckResult.js');
    results.addFailure(
      new Error(
        'Litestream could not restore the database: cannot open /home/ann/.config/litestream.yml for s3://acode-backup/db?key=1 as ann@example.com with secret=abc123def456',
      ),
      NOW,
    );
    results.addFailure(`/home/ann/bin/litestream is not installed\n${'x '.repeat(1000)}`, NOW);
    const [first, second] = rows().map(({ error }) => error);
    expect(first).toBe('Litestream could not restore the database: cannot open …/litestream.yml for [address] as [email] with secret=[hidden]');
    expect(second.startsWith('…/litestream is not installed x x')).toBe(true);
    expect(second.length).toBeLessThanOrEqual(500);
  });

  it('hides the bucket also when it is named without an address', () => {
    const results = load('entities/backupCheckResult.js');
    results.addFailure('cannot fetch db.sqlite3: dial tcp: lookup acode-backup.blr1.digitaloceanspaces.com: no such host', NOW);
    results.addFailure('NoSuchBucket: bucket=acode-backup, region: blr1, AWSAccessKeyId=DO00ABCDEFGHIJKLMNOP', NOW);
    expect(rows().map(({ error }) => error)).toEqual([
      'cannot fetch db.sqlite3: dial tcp: lookup [host]: no such host',
      'NoSuchBucket: bucket=[hidden], region: [hidden], AWSAccessKeyId=[hidden]',
    ]);
  });

  it('hides a path that is encoded, the folder of an account and a bucket that is written as a path', () => {
    const results = load('entities/backupCheckResult.js');
    for (const text of [
      'x: open %2Fhome%2Fann%2Fsecret%2Ffile: nope, s3%3A%2F%2Facode-backup%2Fdb',
      'cannot restore: open /home/ann: permission denied',
      'host id: abc, BucketName: acode-backup',
      'replica s3: cannot list: acode-backup/db/generations/abc123: AccessDenied',
    ]) {
      results.addFailure(text, NOW);
    }
    expect(rows().map(({ error }) => error)).toEqual([
      'x: open …/file: nope, [address]',
      'cannot restore: open [folder]: permission denied',
      'host id: abc, BucketName: [hidden]',
      'replica s3: cannot list: [path]: AccessDenied',
    ]);
  });

  describe('of the cron job', () => {
    let check;
    let notifier;
    let log;
    const job = () =>
      load('crons/backupCheck.js', {
        '../lib/backupCheck': { createBackupCheck: () => () => check() },
        '../lib/cronNotifier': { createNotifier: () => notifier },
        '../lib/log': () => log,
        '../entities/appConfig': {},
      });

    beforeEach(() => {
      notifier = { success: vi.fn(), failure: vi.fn() };
      log = { info: vi.fn(), warn: vi.fn() };
    });

    it('is saved for a check that passed, which is logged and reported as before', async () => {
      check = async () => ({ bytes: 4096, seconds: 12 });
      await job()();
      expect(rows()).toMatchObject([{ ok: 1, bytes: 4096, seconds: 12, error: null }]);
      expect(log.info).toHaveBeenCalledWith('Database restored from its backup and checked', { bytes: 4096, seconds: 12 });
      expect(notifier.success).toHaveBeenCalledOnce();
      expect(notifier.failure).not.toHaveBeenCalled();
    });

    it('is saved for a check that failed, and the notifier still gets the error', async () => {
      const error = new Error('The backup is behind');
      check = async () => {
        throw error;
      };
      await job()();
      expect(rows()).toMatchObject([{ ok: 0, bytes: null, error: 'The backup is behind' }]);
      expect(notifier.failure).toHaveBeenCalledWith(error);
      expect(notifier.success).not.toHaveBeenCalled();
    });

    it('changes nothing about the check when the result can not be saved', async () => {
      const run = job();
      db.exec('DROP TABLE backup_check');
      check = async () => ({ bytes: 1, seconds: 1 });
      await run();
      expect(notifier.success).toHaveBeenCalledOnce();
      expect(notifier.failure).not.toHaveBeenCalled();

      const error = new Error('Litestream could not restore the database');
      check = async () => {
        throw error;
      };
      await run();
      expect(notifier.failure).toHaveBeenCalledExactlyOnceWith(error);
      expect(log.warn).toHaveBeenCalledTimes(2);
      expect(log.warn).toHaveBeenCalledWith('Result of the backup check not saved', { error: expect.any(Error) });
    });
  });
});

describe('summary for the admin tab', () => {
  let results;

  beforeEach(() => {
    results = load('entities/backupCheckResult.js');
    db.exec(`
      CREATE TABLE cron_alert (label TEXT PRIMARY KEY, failures INTEGER NOT NULL DEFAULT 0, emailed_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE cron_run (job TEXT NOT NULL, scheduled_at TEXT NOT NULL, pid INTEGER NOT NULL, started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        finished_at TIMESTAMP, error TEXT, PRIMARY KEY (job, scheduled_at)) WITHOUT ROWID;
    `);
  });

  const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  const run = (job, startedAt, pid, finished = false) =>
    db
      .prepare('INSERT INTO cron_run (job, scheduled_at, pid, started_at, finished_at) VALUES (?, ?, ?, ?, ?)')
      .run(job, new Date(startedAt).toISOString(), pid, sqlTime(startedAt), finished ? sqlTime(startedAt + 90000) : null);

  it('is empty on a server that never checked its backup, also without its tables', async () => {
    db.exec('DROP TABLE backup_check; DROP TABLE cron_alert; DROP TABLE cron_run');
    expect(await insights({ enabled: () => false }).summary()).toEqual({
      enabled: false,
      next: null,
      running: null,
      last: null,
      lastSuccess: null,
      restored: null,
      totals: { checks: 0, failed: 0, since: null },
      checks: [],
      failures: 0,
      daily: expect.any(Array),
      database: { bytes: null, wal: null },
    });
  });

  it('gives the last check, the last one that passed and the failures in a row', async () => {
    results.addSuccess({ bytes: 4000, seconds: 9 }, NOW - 2 * DAY);
    results.addFailure('The backup is behind', NOW - DAY);
    results.addFailure('Litestream could not restore the database: it took longer than 10 minutes', NOW - HOUR);
    db.prepare("INSERT INTO cron_alert (label, failures) VALUES ('Backup check', 2), ('Store sales', 7)").run();
    // Older than the 90 days that results are kept, which only a new result deletes: not counted or listed.
    db.prepare('INSERT INTO backup_check (checked_at, ok, bytes, seconds) VALUES (?, 1, 1, 1), (?, 0, NULL, NULL)').run(
      NOW - 91 * DAY,
      NOW - 200 * DAY,
    );
    const summary = await insights().summary();
    expect(summary.last).toEqual({
      at: NOW - HOUR,
      ok: false,
      bytes: null,
      seconds: null,
      error: 'Litestream could not restore the database: it took longer than 10 minutes',
    });
    expect(summary.lastSuccess).toBe(NOW - 2 * DAY);
    expect(summary.restored).toEqual({ bytes: 4000, seconds: 9 });
    expect(summary.failures).toBe(2);
    expect(summary.totals).toEqual({ checks: 3, failed: 2, since: NOW - 2 * DAY });
    expect(summary.checks.map(({ at, ok }) => [at, ok])).toEqual([
      [NOW - HOUR, false],
      [NOW - DAY, false],
      [NOW - 2 * DAY, true],
    ]);
  });

  it('lists the latest 30 checks, and redacts a reason that was saved in another way', async () => {
    for (let day = 40; day >= 1; day--) results.addSuccess({ bytes: day, seconds: 1 }, NOW - day * DAY);
    db.prepare('INSERT INTO backup_check (checked_at, ok, error) VALUES (?, 0, ?)').run(NOW, 'No answer from ann@example.com');
    const { checks, totals, last } = await insights().summary();
    expect(checks).toHaveLength(30);
    expect(checks.at(-1).at).toBe(NOW - 29 * DAY);
    expect(totals).toMatchObject({ checks: 41, failed: 1 });
    expect(last.error).toBe('No answer from [email]');
  });

  it('gives the copy of each of the last 30 days in UTC, today last, and nothing for days without a check that passed', async () => {
    results.addSuccess({ bytes: 100, seconds: 5 }, Date.parse('2026-12-24T00:00:00Z'));
    results.addSuccess({ bytes: 200, seconds: 6 }, Date.parse('2026-12-24T23:59:59Z'));
    results.addFailure('The backup is behind', Date.parse('2026-12-23T04:40:00Z'));
    results.addSuccess({ bytes: 300, seconds: 7 }, Date.parse('2026-12-25T04:41:00Z'));
    results.addSuccess({ bytes: 50, seconds: 1 }, Date.parse('2026-11-25T23:00:00Z'));
    const { daily } = await insights().summary();
    expect(daily).toHaveLength(30);
    expect(daily[0]).toEqual({ day: '2026-11-26', bytes: null, seconds: null });
    expect(daily.slice(-3)).toEqual([
      { day: '2026-12-23', bytes: null, seconds: null },
      { day: '2026-12-24', bytes: 200, seconds: 6 },
      { day: '2026-12-25', bytes: 300, seconds: 7 },
    ]);
  });

  it('says when the next check is, only if this server has the job', async () => {
    const jobs = () => [
      { name: 'clean-db', cronTime: '0 3 * * *', next: NOW + HOUR },
      { name: 'backup-check', cronTime: '40 4 * * *', next: NOW + 5 * HOUR },
    ];
    expect((await insights({ jobs }).summary()).next).toBe(NOW + 5 * HOUR);
    expect((await insights({ jobs: () => jobs().slice(0, 1) }).summary()).next).toBeNull();
  });

  it('says that a check is running while its process is there, and not for a finished or an old one', async () => {
    const alive = new Set([11, 33, 44]);
    const isRunning = (pid) => alive.has(pid);
    const running = async () => (await insights({ isRunning }).summary()).running;
    run('backup-check', NOW - 3 * DAY, 11, true);
    run('store-sales', NOW - 60000, 11);
    // Interrupted: its process is gone.
    run('backup-check', NOW - 2 * DAY, 22);
    // The number of this process belongs to another one by now.
    run('backup-check', NOW - 2 * HOUR, 33);
    expect(await running()).toBeNull();
    run('backup-check', NOW - 60000, 44);
    expect(await running()).toBe(NOW - 60000);
    alive.delete(44);
    expect(await running()).toBeNull();
  });

  it('measures the live database and its write-ahead log, and sends nothing about where they are', async () => {
    fs.writeFileSync(path.join(dir, 'db.sqlite3'), Buffer.alloc(8192));
    expect((await insights().summary()).database).toEqual({ bytes: 8192, wal: null });
    fs.writeFileSync(path.join(dir, 'db.sqlite3-wal'), Buffer.alloc(300));
    const summary = await insights().summary();
    expect(summary.database).toEqual({ bytes: 8192, wal: 300 });
    expect(JSON.stringify(summary)).not.toContain(dir);
  });
});
