import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import loadWithDb from './fixtures/loadWithDb.cjs';

// The server adds this account, with id 1, to a new database.
const ENV = {
  SALT: 'test',
  ADMIN_NAME: 'Dev',
  ADMIN_EMAIL: 'dev@example.com',
  ADMIN_GITHUB: 'dev',
  ADMIN_WEBSITE: 'https://example.com',
  ADMIN_PASSWORD: 'test',
};
const DEVELOPERS = [101, 102, 103];
let dir;
let db;
let sendEmail;
let calcEarnings;
let downloadReport;
let setAuth;
let load;
let connection;

beforeEach(async () => {
  for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acode-earnings-'));
  const file = path.join(dir, 'test.sqlite3');
  sendEmail = vi.fn().mockResolvedValue();
  calcEarnings = { indexReport: () => new Map(), total: vi.fn(async () => 100) };
  downloadReport = vi.fn(async () => []);
  setAuth = vi.fn(async () => {});
  ({ db: connection, load } = loadWithDb(file, {
    'lib/gapis.js': () => setAuth(),
    'lib/downloadGr.js': (...args) => downloadReport(...args),
    'lib/sendEmail.js': (...args) => sendEmail(...args),
    'lib/calcEarnings.js': calcEarnings,
  }));
  load('entities/user.js');
  load('lib/updateEarnings.js');
  load('lib/interruptedEarnings.js');
  await new Promise((resolve) => setTimeout(resolve, 50));
  db = new Database(file);
  db.pragma('foreign_keys = OFF');
  for (const id of DEVELOPERS) {
    db.prepare("INSERT INTO user (id, name, email, password, created_at) VALUES (?, ?, ?, 'x', '2026-01-01 00:00:00')").run(
      id,
      `Dev ${id}`,
      `dev${id}@example.com`,
    );
    db.prepare("INSERT INTO plugin (id, sku, name, version, user_id, created_at) VALUES (?, ?, ?, '1.0.0', ?, '2026-01-01 00:00:00')").run(
      `p${id}`,
      `s${id}`,
      `P${id}`,
      id,
    );
  }
});
afterEach(() => {
  db.close();
  connection.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const settle = () => load('lib/interruptedEarnings.js')();
const run = (year, month) => load('lib/updateEarnings.js')(year, month);
const saved = (month = 9) =>
  db
    .prepare('SELECT user_id FROM user_earnings WHERE year = 2026 AND month = ? ORDER BY user_id')
    .all(month)
    .map((row) => row.user_id);
const holds = () =>
  db
    .prepare("SELECT key FROM app_config WHERE key GLOB 'earnings-hold:*' ORDER BY key")
    .all()
    .map((row) => row.key);
const hold = (id) => `earnings-hold:${id}:2026:9:EARNINGS_RUN_FAILED`;
const runs = () => db.prepare('SELECT detail FROM active_run').all();
/** The heartbeat stopped more than five minutes ago. */
const wait = () => db.prepare('UPDATE active_run SET seen_at = seen_at - 301000').run();

async function interruptAt(id) {
  const child = fork(path.join(import.meta.dirname, 'fixtures/earningsWorker.cjs'), [path.join(dir, 'test.sqlite3'), id], {
    env: { PATH: process.env.PATH, ...ENV },
    silent: true,
  });
  let output = '';
  child.stderr.on('data', (data) => {
    output += data;
  });
  const [message] = await Promise.race([once(child, 'message'), once(child, 'exit')]);
  if (message !== 'hanging') throw new Error(`The run did not get there:\n${output}`);
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

it('holds the developers that a killed run did not reach, and emails once', async () => {
  await interruptAt(102);
  expect(saved()).toEqual([101]);
  // It may still be going, as far as anyone can tell.
  await settle();
  expect(holds()).toEqual([]);

  wait();
  await settle();
  expect(holds()).toEqual([hold(102), hold(103)]);
  expect(sendEmail).toHaveBeenCalledOnce();
  const [email, , , message] = sendEmail.mock.calls[0];
  expect(email).toBe('dev@example.com');
  expect(message).toContain('October 2026');
  expect(message).toContain('<strong>2</strong> developers');
  expect(message).toContain('node server/lib/updateEarnings 2026 9');
  expect(runs()).toEqual([]);
  await settle();
  expect(sendEmail).toHaveBeenCalledOnce();
}, 20000);

it('releases them when the month is run again', async () => {
  await interruptAt(102);
  wait();
  await settle();
  await run(2026, 9);
  expect(saved()).toEqual(DEVELOPERS);
  expect(holds()).toEqual([]);
  expect(runs()).toEqual([]);
}, 20000);

it('holds them before the next month is paid, even if nothing checked until then', async () => {
  await interruptAt(102);
  wait();
  await expect(run(2026, 10)).rejects.toThrow('holds for users: 102, 103');
  expect(saved(10)).toEqual(DEVELOPERS);
  expect(holds()).toEqual([hold(102), hold(103)]);
}, 20000);

it('does not disturb a run that is going', async () => {
  await interruptAt(102);
  wait();
  const active = load('entities/activeRun.js').start('earnings', '2026:9');
  await settle();
  expect(holds()).toEqual([]);
  expect(runs()).toHaveLength(2);
  active.finish();
  await settle();
  expect(holds()).toEqual([hold(102), hold(103)]);
}, 20000);

it('holds first and reports again later when the email fails', async () => {
  await interruptAt(102);
  wait();
  sendEmail.mockRejectedValueOnce(new Error('No connection'));
  await settle();
  expect(holds()).toHaveLength(2);
  expect(runs()).toHaveLength(1);
  await settle();
  expect(sendEmail).toHaveBeenCalledTimes(2);
  expect(sendEmail.mock.calls[1][3]).toContain('<strong>2</strong> developers');
  expect(runs()).toEqual([]);
}, 20000);

it('holds nobody after a run that finished or failed by itself', async () => {
  await run(2026, 9);
  calcEarnings.total.mockRejectedValueOnce(new Error('Corrupt row'));
  await expect(run(2026, 10)).rejects.toThrow('Corrupt row');
  expect(runs()).toEqual([]);
  const before = holds();
  await settle();
  expect(holds()).toEqual(before);
  expect(sendEmail).not.toHaveBeenCalled();
});

describe('a run that fails before it reaches a developer', () => {
  it('holds everyone when a report cannot be downloaded, until the month is run again', async () => {
    downloadReport.mockRejectedValueOnce(new Error('Google is down'));
    const { message } = await run(2026, 9).catch((error) => error);
    expect(message).toContain('Google is down. The month is not saved for 3 developers');
    expect(message).toContain('node server/lib/updateEarnings 2026 9');
    expect(holds()).toEqual(DEVELOPERS.map(hold));
    // Settled already, so it is not reported as interrupted too.
    expect(runs()).toEqual([]);

    await expect(run(2026, 10)).rejects.toThrow('holds for users: 101, 102, 103');
    expect(holds()).toEqual(DEVELOPERS.map(hold));
    await run(2026, 9);
    expect(holds()).toEqual([]);
  });

  it('includes the Google sign-in of the scheduled job', async () => {
    setAuth.mockRejectedValue(new Error('Invalid key'));
    // It fails, so that its run is saved as failed.
    await expect(load('crons/updateEarnings.js')()).rejects.toThrow('Invalid key');
    expect(holds()).toHaveLength(3);
    expect(sendEmail).toHaveBeenCalledOnce();
    expect(sendEmail.mock.calls[0][3]).toMatch(/Invalid key.*3 developers/);
    expect(calcEarnings.total).not.toHaveBeenCalled();
  });

  it.each([
    ['completed', async () => {}],
    [
      'failed',
      async () => {
        throw new Error('Invalid key');
      },
    ],
  ])('only logs a refused email that the scheduled job %s', async (result, signIn) => {
    setAuth.mockImplementation(signIn);
    sendEmail.mockRejectedValue(new Error('Refused'));
    await load('crons/updateEarnings.js')().catch(() => {});
    const refused = `Email not sent  subject="Monthly cron job ${result}" error="unknown error"`;
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.stringContaining(refused)));
  });

  it('skips developers whose month is saved, and those who had no plugin yet', async () => {
    db.prepare('INSERT INTO user_earnings (user_id, amount, month, year) VALUES (101, 5, 9, 2026)').run();
    db.prepare("UPDATE plugin SET created_at = '2026-11-01 00:00:00' WHERE user_id = 103").run();
    downloadReport.mockRejectedValueOnce(new Error('Google is down'));
    await expect(run(2026, 9)).rejects.toThrow('for 1 developers');
    expect(holds()).toEqual([hold(102)]);
  });

  it('is held by the next check when that fails too', async () => {
    downloadReport.mockRejectedValueOnce(new Error('Google is down'));
    const review = load('lib/earningsReview.js');
    vi.spyOn(review, 'hold').mockRejectedValueOnce(new Error('database is locked'));
    await expect(run(2026, 9)).rejects.toThrow('could NOT be held yet');
    expect(holds()).toEqual([]);
    expect(runs()).toEqual([{ detail: '2026:9' }]);
    wait();
    await settle();
    expect(holds()).toEqual(DEVELOPERS.map(hold));
    expect(runs()).toEqual([]);
  });
});

it('follows ownership in that month, not today', async () => {
  // 103 got its only plugin from 104 in November, so only 104 earned with it in October.
  db.prepare("INSERT INTO user (id, name, email, password) VALUES (104, 'Dev 104', 'dev104@example.com', 'x')").run();
  db.prepare(
    `INSERT INTO plugin_transfer (plugin_id, plugin_name, from_user_id, to_user_id, agreement_version, created_at)
     VALUES ('p103', 'P103', 104, 103, '1', '2026-11-05 00:00:00')`,
  ).run();
  downloadReport.mockRejectedValueOnce(new Error('Google is down'));
  await expect(run(2026, 9)).rejects.toThrow('for 3 developers');
  expect(holds()).toEqual([hold(101), hold(102), hold(104)]);
});

it('holds a developer later when their month could neither be saved nor held', async () => {
  calcEarnings.total.mockImplementation(async (_year, _month, user) => {
    if (user.id === 102) throw new Error('Corrupt row');
    return 100;
  });
  const review = load('lib/earningsReview.js');
  vi.spyOn(review, 'hold').mockRejectedValueOnce(new Error('database is locked'));
  await expect(run(2026, 9)).rejects.toThrow('User 102 could NOT be held');
  expect(holds()).toEqual([]);
  wait();
  await settle();
  expect(holds()).toEqual([hold(102)]);
  expect(runs()).toEqual([]);
});

describe('the scheduled run', () => {
  const slot = new Date('2026-11-16T00:00:00Z');
  const begin = () => load('lib/updateEarnings.js').begin(2026, 9);

  it('is found even if the process stops right after claiming it', async () => {
    const { runOnce } = load('crons/schedule.js');
    // Never gets to do anything.
    runOnce('monthly-earnings', slot, () => new Promise(() => {}), begin);
    await vi.waitFor(() => expect(runs()).toEqual([{ detail: '2026:9' }]));
    wait();
    await settle();
    expect(holds()).toEqual(DEVELOPERS.map(hold));
  });

  it('is not claimed when it cannot be marked, so it is tried again', () => {
    const cronRun = load('entities/cronRun.js');
    const planned = '2026-11-16T00:00:00Z';
    expect(() =>
      cronRun.claim('monthly-earnings', planned, () => {
        throw new Error('disk full');
      }),
    ).toThrow('disk full');
    const { started } = cronRun.claim('monthly-earnings', planned, begin);
    expect(cronRun.claim('monthly-earnings', planned, begin)).toBeNull();
    expect(runs()).toHaveLength(1);
    started.run.finish();
  });

  it('uses the month it was marked with, and leaves nothing behind', async () => {
    const { runOnce } = load('crons/schedule.js');
    const job = load('crons/updateEarnings.js');
    expect(job.begin).toBe(load('lib/updateEarnings.js').begin);
    await runOnce('monthly-earnings', slot, job, begin);
    expect(saved()).toEqual(DEVELOPERS);
    expect(runs()).toEqual([]);
  });
});
