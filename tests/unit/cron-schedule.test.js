import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import loadWithDb from './fixtures/loadWithDb.cjs';

const SLOT = new Date('2026-12-16T00:00:00.000Z');
let dir;
let file;
let open;
let jobs;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acode-cron-'));
  file = path.join(dir, 'test.sqlite3');
  open = [];
  jobs = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const job of jobs) job.stop();
  for (const db of open) db.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function worker(stubs) {
  const loaded = loadWithDb(file, stubs);
  open.push(loaded.db);
  return { db: loaded.db, load: loaded.load, ...loaded.load('crons/schedule.js') };
}

const rows = (db) => db.prepare('SELECT job, scheduled_at, finished_at IS NOT NULL AS finished, error FROM cron_run ORDER BY scheduled_at').all();

describe('separate processes', () => {
  async function startWorkers(count) {
    const db = new Database(file);
    open.push(db);
    db.exec('CREATE TABLE ran (slot TEXT NOT NULL, pid INTEGER NOT NULL)');
    const children = Array.from({ length: count }, () => fork(path.join(import.meta.dirname, 'fixtures/cronWorker.cjs'), [file]));
    await Promise.all(children.map((child) => once(child, 'message')));
    return { db, children };
  }

  it('runs every scheduled time once when several processes compete for it', async () => {
    const { db, children } = await startWorkers(4);
    const slots = Array.from({ length: 50 }, (_, index) => new Date(SLOT.getTime() + index * 15 * 60 * 1000).toISOString());
    const results = Promise.all(children.map((child) => once(child, 'message')));
    const startAt = Date.now() + 100;
    for (const child of children) child.send({ startAt, slots });
    const ran = (await results).map(([message]) => message.ran);
    for (const child of children) child.kill();

    expect(ran.reduce((sum, count) => sum + count, 0)).toBe(slots.length);
    expect(
      db
        .prepare('SELECT slot FROM ran ORDER BY slot')
        .all()
        .map((row) => row.slot),
    ).toEqual(slots);
  }, 20000);

  it('does not repeat a run whose process died, and the others run the next one', async () => {
    const { db, children } = await startWorkers(2);
    const [first, second] = children;
    const next = new Date(SLOT.getTime() + 86400000).toISOString();
    first.send({ startAt: 0, slots: [SLOT.toISOString()], crash: true });
    await once(first, 'exit');
    second.send({ startAt: 0, slots: [SLOT.toISOString(), next] });
    const [message] = await once(second, 'message');
    second.kill();

    expect(message.ran).toBe(1);
    expect(db.prepare('SELECT slot, pid FROM ran ORDER BY slot').all()).toEqual([
      { slot: SLOT.toISOString(), pid: first.pid },
      { slot: next, pid: second.pid },
    ]);
    expect(rows(db).map((row) => row.finished)).toEqual([0, 1]);
  }, 20000);
});

describe('schedule', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-16T00:07:00Z') }));

  it('runs each time in one of the workers, also after one of them stops', async () => {
    const tasks = [vi.fn(async () => {}), vi.fn(async () => {})];
    const workers = tasks.map(() => worker());
    jobs = workers.map(({ schedule }, index) => schedule('sync', '*/15 * * * *', tasks[index]));
    const runs = () => tasks[0].mock.calls.length + tasks[1].mock.calls.length;

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(runs()).toBe(1);
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(runs()).toBe(2);

    const before = tasks[1].mock.calls.length;
    jobs[0].stop();
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(tasks[1].mock.calls.length).toBe(before + 2);
    expect(rows(workers[0].db).map((row) => row.scheduled_at)).toEqual([
      '2026-12-16T00:15:00Z',
      '2026-12-16T00:30:00Z',
      '2026-12-16T00:45:00Z',
      '2026-12-16T01:00:00Z',
    ]);
  });

  it('claims the planned time when a worker is late', async () => {
    const [first, second] = [worker(), worker()];
    const [onTime, late] = [vi.fn(async () => {}), vi.fn(async () => {})];
    jobs = [second.schedule('sync', '*/15 * * * *', late)];
    await first.runOnce('sync', new Date('2026-12-16T00:15:00Z'), onTime);
    // The timer fires late, as it does while the worker is busy.
    vi.setSystemTime(new Date('2026-12-16T00:09:00Z'));
    await vi.advanceTimersByTimeAsync(8 * 60 * 1000);
    expect(onTime).toHaveBeenCalledOnce();
    expect(late).not.toHaveBeenCalled();
  });

  it('lists its jobs with their next time, also those that were not started', async () => {
    const { schedule, stopAll, listJobs } = worker();
    jobs.push(schedule('sync', '*/15 * * * *', async () => {}));
    await stopAll();
    jobs.push(schedule('daily', '0 1 * * *', async () => {}));
    expect(listJobs().map(({ name, cronTime }) => [name, cronTime])).toEqual([
      ['sync', '*/15 * * * *'],
      ['daily', '0 1 * * *'],
    ]);
    const [{ next }] = listJobs();
    expect(new Date(next).toISOString()).toBe('2026-12-16T00:15:00.000Z');
    vi.setSystemTime(new Date('2026-12-16T00:16:00Z'));
    expect(new Date(listJobs()[0].next).toISOString()).toBe('2026-12-16T00:30:00.000Z');
  });
});

describe('runMissed', () => {
  const TIME = '20 */3 * * *';
  // The time zone of the server decides which hours are planned, but not the distance between them.
  const claimed = (db) => rows(db).map((row) => Date.parse(row.scheduled_at));
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-31T19:57:00Z') }));

  it('runs the last planned time in one worker soon after the start, and not again after another one', async () => {
    const task = vi.fn(async () => {});
    const [a, b, c] = [worker(), worker(), worker()];
    for (const { runMissed } of [a, b]) runMissed('sales', TIME, task);
    // A worker that crashes at once claims nothing.
    await vi.advanceTimersByTimeAsync(29_000);
    expect(task).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(task).toHaveBeenCalledOnce();
    const [slot] = claimed(a.db);
    expect(slot).toBeLessThanOrEqual(Date.now());
    expect(Date.now() - slot).toBeLessThan(3 * 3600 * 1000);

    c.runMissed('sales', TIME, task);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(task).toHaveBeenCalledOnce();

    // The next planned one is a run of its own.
    jobs = [c.schedule('sales', TIME, task)];
    await vi.advanceTimersByTimeAsync(3 * 3600 * 1000);
    expect(task).toHaveBeenCalledTimes(2);
    expect(claimed(a.db)[1] - slot).toBe(3 * 3600 * 1000);
  });

  it('leaves a time alone that was run as planned, or failed', async () => {
    const { db, runMissed, schedule } = worker();
    const task = vi.fn().mockRejectedValue(new Error('No network'));
    jobs = [schedule('sales', TIME, task)];
    await vi.advanceTimersByTimeAsync(3 * 3600 * 1000);
    expect(task).toHaveBeenCalledOnce();
    runMissed('sales', TIME, task);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(task).toHaveBeenCalledOnce();
    expect(rows(db)).toHaveLength(1);
  });

  it('repeats an interrupted run once, in one worker, but not while its process is still there', async () => {
    const [a, b] = [worker(), worker()];
    const task = vi.fn(async () => {});
    const start = async () => {
      for (const { runMissed } of [a, b]) runMissed('sales', TIME, task);
      await vi.advanceTimersByTimeAsync(31_000);
    };
    await start();
    const [{ scheduled_at: slot }] = rows(a.db);
    const interrupt = (pid) => a.db.prepare('UPDATE cron_run SET finished_at = NULL, pid = ?').run(pid);
    const { pid: gone } = spawnSync(process.execPath, ['--version']);
    a.db.exec("DELETE FROM cron_run WHERE job <> 'sales'");
    task.mockClear();

    interrupt(process.ppid);
    await start();
    expect(task).not.toHaveBeenCalled();

    interrupt(gone);
    // The planned run itself never takes one over.
    expect(await a.runOnce('sales', new Date(slot), task)).toBe(false);
    await start();
    expect(task).toHaveBeenCalledOnce();
    expect(rows(a.db)).toEqual([{ job: 'sales', scheduled_at: slot, finished: 1, error: null }]);

    // It may be what stops the process, so the second time is the last.
    a.db.prepare("UPDATE cron_run SET finished_at = NULL, pid = ?, error = 'Interrupted before'").run(gone);
    await start();
    expect(task).toHaveBeenCalledOnce();
  });

  it('finds the last time of rare jobs, and logs a failure instead of ending the process', async () => {
    const { db, runMissed } = worker();
    runMissed('rare', '0 0 16 * *', vi.fn().mockRejectedValue(new Error('No network')));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(claimed(db)).toEqual([new Date(2026, 11, 16).getTime()]);
    expect(rows(db)[0].error).toBe('No network');
  });
});

describe('runOnce', () => {
  it('keeps jobs and times apart', async () => {
    const { db, runOnce } = worker();
    const task = vi.fn(async () => {});
    expect(await runOnce('daily', SLOT, task)).toBe(true);
    expect(await runOnce('daily', SLOT, task)).toBe(false);
    expect(await runOnce('monthly', SLOT, task)).toBe(true);
    expect(await runOnce('daily', new Date(SLOT.getTime() + 86400000), task)).toBe(true);
    expect(task).toHaveBeenCalledTimes(3);
    expect(rows(db)).toHaveLength(3);
  });

  it('records a failed run and does not repeat it', async () => {
    const { db, runOnce } = worker();
    const task = vi.fn().mockRejectedValue(new Error('No network'));
    await expect(runOnce('daily', SLOT, task)).rejects.toThrow('No network');
    expect(await runOnce('daily', SLOT, task)).toBe(false);
    expect(rows(db)).toEqual([{ job: 'daily', scheduled_at: '2026-12-16T00:00:00Z', finished: 1, error: 'No network' }]);
  });

  it('tries again while the database is locked, and never runs without a claim', async () => {
    vi.useFakeTimers({ now: SLOT });
    const { load, runOnce } = worker();
    const claim = vi.spyOn(load('entities/cronRun.js'), 'claim').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    const task = vi.fn(async () => {});
    const run = runOnce('daily', SLOT, task);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await run).toBe(true);

    claim.mockImplementation(() => {
      throw new Error('database is locked');
    });
    const failed = expect(runOnce('monthly', SLOT, task)).rejects.toThrow('it was not run here');
    await vi.advanceTimersByTimeAsync(60000);
    await failed;
    expect(task).toHaveBeenCalledOnce();
  });

  it('deletes rows of the job that are older than 90 days', async () => {
    const { db, runOnce } = worker();
    const old = new Date(Date.now() - 91 * 86400000);
    db.prepare("INSERT INTO cron_run (job, scheduled_at, pid) VALUES ('daily', ?, 1), ('other', ?, 1)").run(old.toISOString(), old.toISOString());
    await runOnce('daily', new Date(), async () => {});
    expect(rows(db).map((row) => row.job)).toEqual(['other', 'daily']);
  });
});

describe('stopAll', () => {
  it('waits for the job that is running, and claims nothing afterwards', async () => {
    const { db, runOnce, stopAll } = worker();
    let finish;
    const task = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const run = runOnce('daily', SLOT, task);
    await vi.waitFor(() => expect(task).toHaveBeenCalledOnce());

    const stopped = vi.fn();
    const stopping = stopAll().then(stopped);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).not.toHaveBeenCalled();
    finish();
    await stopping;
    expect(await run).toBe(true);

    // The other workers claim this time.
    expect(await runOnce('daily', new Date(SLOT.getTime() + 86400000), task)).toBe(false);
    expect(task).toHaveBeenCalledOnce();
    expect(rows(db)).toEqual([{ job: 'daily', scheduled_at: '2026-12-16T00:00:00Z', finished: 1, error: null }]);
  });

  it('ends the timers of all jobs, and starts none afterwards', async () => {
    vi.useFakeTimers({ now: SLOT });
    const { schedule, runMissed, stopAll } = worker();
    const task = vi.fn(async () => {});
    jobs.push(schedule('often', '* * * * *', task));
    runMissed('often', '* * * * *', task);
    await stopAll();
    // As `node server/main --check` loads the jobs.
    const later = schedule('later', '* * * * *', task);
    jobs.push(later);
    runMissed('later', '* * * * *', task);
    expect(later.isActive).toBe(false);

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(task).not.toHaveBeenCalled();
  });
});

describe('jobs', () => {
  it('schedules every job through the claim', () => {
    const schedule = vi.fn();
    const runMissed = vi.fn();
    const job = async () => {};
    const stubs = Object.fromEntries(
      ['updateOrders', 'updateEarnings', 'cleanDb', 'updateSponsors', 'updateRazorpayOrders', 'updateStoreSales'].map((name) => [
        `crons/${name}.js`,
        job,
      ]),
    );
    const { db, load } = loadWithDb(file, { ...stubs, 'crons/schedule.js': { runMissed, schedule } });
    open.push(db);
    load('crons/index.js');
    expect(schedule.mock.calls.map(([name, time]) => [name, time])).toEqual([
      ['daily', '0 1 * * *'],
      ['monthly-earnings', '0 0 16 * *'],
      ['interrupted-earnings', '7-59/15 * * * *'],
      ['store-sales', '20 */3 * * *'],
      ['razorpay-sync', '*/15 * * * *'],
    ]);
    // Another time would claim a run of its own.
    expect(runMissed.mock.calls).toEqual([schedule.mock.calls[3]]);
  });

  it('checks the backup only where it is asked to, and again after a check that was interrupted', () => {
    const jobs = (env) => {
      const schedule = vi.fn();
      const runMissed = vi.fn();
      const job = async () => {};
      const stubs = Object.fromEntries(
        ['updateOrders', 'updateEarnings', 'cleanDb', 'updateSponsors', 'updateRazorpayOrders', 'updateStoreSales', 'backupCheck'].map((name) => [
          `crons/${name}.js`,
          job,
        ]),
      );
      vi.stubEnv('BACKUP_CHECK', env);
      const { db, load } = loadWithDb(file, { ...stubs, 'crons/schedule.js': { runMissed, schedule } });
      open.push(db);
      load('crons/index.js');
      const named = (calls) => calls.filter(([name]) => name === 'backup-check').map(([name, time]) => [name, time]);
      return { planned: named(schedule.mock.calls), repeated: named(runMissed.mock.calls) };
    };
    try {
      expect(jobs('')).toEqual({ planned: [], repeated: [] });
      expect(jobs('true')).toEqual({ planned: [['backup-check', '40 4 * * *']], repeated: [['backup-check', '40 4 * * *']] });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('loads store sales in one process at a time, and the next planned run waits instead of counting as finished', async () => {
    const NEXT = new Date(SLOT.getTime() + 3 * 3600 * 1000);
    const loads = [];
    const [a, b] = [worker(), worker()].map(({ db, load, runOnce }) => {
      vi.spyOn(load('lib/storeSales.js'), 'syncStoreSales').mockImplementation(
        () => new Promise((resolve, reject) => loads.push({ resolve, reject })),
      );
      return { db, runOnce, update: load('crons/updateStoreSales.js') };
    });
    const locks = () => a.db.prepare('SELECT name FROM work_lock').pluck().all();
    const wait = () => new Promise((resolve) => setTimeout(resolve, 400));

    // Both at once, so that a check before the start would let both in.
    const runs = [a.runOnce('sales', SLOT, a.update), b.runOnce('sales', NEXT, b.update)].map((run) => run.catch((error) => error.message));
    await wait();
    expect(loads).toHaveLength(1);
    // What `revenue.js` looks for.
    expect(locks()).toEqual(['cron:store-sales']);
    expect(rows(a.db).map((row) => row.finished)).toEqual([0, 0]);

    // The other one loads even if this one failed.
    loads[0].reject(new Error('No network'));
    await wait();
    expect(loads).toHaveLength(2);
    expect(rows(a.db).map((row) => row.finished)).toEqual([1, 0]);
    loads[1].resolve();
    expect(await Promise.all(runs)).toEqual(['No network', true]);
    expect(rows(a.db).map((row) => [row.finished, row.error])).toEqual([
      [1, 'No network'],
      [1, null],
    ]);
    expect(locks()).toEqual([]);
  });
});

describe('failure alerts', () => {
  const notifiers = (sendEmail) =>
    [1, 2, 3].map(() => worker({ 'lib/sendEmail.js': sendEmail }).load('lib/cronNotifier.js').createNotifier('Razorpay sync', { threshold: 3 }));

  it('counts failures in a row over all workers and emails once', () => {
    const sendEmail = vi.fn().mockResolvedValue();
    const [a, b, c] = notifiers(sendEmail);
    a.failure(new Error('Down'));
    b.failure(new Error('Down'));
    expect(sendEmail).not.toHaveBeenCalled();
    c.failure(new Error('Down'));
    a.failure(new Error('Down'));
    expect(sendEmail.mock.calls.map((call) => call[2])).toEqual(['Razorpay sync cron failing']);

    b.success();
    c.success();
    expect(sendEmail.mock.calls.map((call) => call[2])).toEqual(['Razorpay sync cron failing', 'Razorpay sync cron recovered']);
  });

  it('starts over after a success in another worker', () => {
    const sendEmail = vi.fn().mockResolvedValue();
    const [a, b] = notifiers(sendEmail);
    a.failure(new Error('Down'));
    a.failure(new Error('Down'));
    b.success();
    a.failure(new Error('Down'));
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('still emails when the count cannot be saved', () => {
    const sendEmail = vi.fn().mockResolvedValue();
    const [a] = notifiers(sendEmail);
    open[0].exec('DROP TABLE cron_alert');
    for (let run = 0; run < 4; run++) a.failure(new Error('Disk full'));
    expect(sendEmail).toHaveBeenCalledOnce();
  });
});

describe('active runs', () => {
  const activeRuns = () => [worker(), worker()].map(({ load }) => load('entities/activeRun.js'));

  it('is seen by other workers until it finishes', () => {
    const [a, b] = activeRuns();
    const run = a.start('earnings');
    expect(b.isActive('earnings')).toBe(true);
    expect(b.isActive('other')).toBe(false);
    const second = b.start('earnings');
    run.finish();
    expect(a.isActive('earnings')).toBe(true);
    second.finish();
    expect(a.isActive('earnings')).toBe(false);
  });

  it('stays active while it reports, and expires when its process stopped', () => {
    vi.useFakeTimers({ now: SLOT });
    const [a, b] = activeRuns();
    const run = a.start('earnings');
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(b.isActive('earnings')).toBe(true);

    // A loop that never lets timers run.
    vi.setSystemTime(Date.now() + 4 * 60 * 1000);
    run.keepAlive();
    vi.setSystemTime(Date.now() + 4 * 60 * 1000);
    expect(b.isActive('earnings')).toBe(true);

    vi.setSystemTime(Date.now() + 2 * 60 * 1000);
    expect(b.isActive('earnings')).toBe(false);
    run.finish();
  });
});
