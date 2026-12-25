import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import serverCopy from './fixtures/serverCopy.cjs';

const WORKER = path.resolve(import.meta.dirname, 'fixtures/lockWorker.cjs');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let copy;
let first;
let second;

beforeEach(() => {
  copy = serverCopy();
  first = connect();
  second = connect();
});

afterEach(() => {
  vi.useRealTimers();
  first.db.close();
  second.db.close();
  copy.remove();
});

/** The lock with its own copy of the modules, so with its own connection to the test database. */
function connect() {
  const load = createRequire(path.join(copy.root, 'server/main.js'));
  for (const file of Object.keys(load.cache)) if (file.startsWith(path.join(copy.root, 'server'))) delete load.cache[file];
  return { db: load('./lib/db'), store: load('./entities/workLock'), withLock: load('./lib/processLock').createProcessLock('test') };
}

const rows = () => first.db.prepare('SELECT name, pid, seen_at FROM work_lock').all();

/** Holds a lock until `finish` is called. */
async function holdLock({ withLock }, key = 'p') {
  let finish;
  const finished = new Promise((resolve) => {
    finish = resolve;
  });
  let lock;
  const done = await new Promise((resolve) => {
    const task = withLock(key, (held) => {
      lock = held;
      resolve(() => task);
      return finished;
    });
  });
  return { lock, finish, done };
}

function addRow({ pid = process.pid, host, seenAt = Date.now() } = {}) {
  first.db
    .prepare('INSERT INTO work_lock (name, owner, pid, host, seen_at) VALUES (?, ?, ?, ?, ?)')
    .run('test:p', 'someone', pid, host ?? createRequire(import.meta.url)('node:os').hostname(), seenAt);
}

const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

describe('createProcessLock', () => {
  it('runs tasks of one process in arrival order and leaves no row', async () => {
    const events = [];
    const task = (name) => async () => {
      events.push(`start ${name}`);
      await wait(5);
      events.push(`end ${name}`);
      return name;
    };
    expect(await Promise.all(['a', 'b', 'c'].map((name) => first.withLock('p', task(name))))).toEqual(['a', 'b', 'c']);
    expect(events).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
    expect(rows()).toEqual([]);
  });

  it('makes another connection wait for the same key only', async () => {
    const held = await holdLock(first);
    await expect(second.withLock('q', async () => 'q')).resolves.toBe('q');

    let ran = false;
    const waiting = second.withLock('p', async () => {
      ran = true;
    });
    await wait(300);
    expect(ran).toBe(false);
    held.finish();
    await waiting;
    expect(ran).toBe(true);
  });

  it('loses no update when processes compete', async () => {
    const file = path.join(copy.root, 'counter');
    fs.writeFileSync(file, '0');
    await Promise.all(
      [1, 2, 3].map(() =>
        promisify(execFile)(process.execPath, [WORKER, copy.root, file, '15'], { cwd: copy.root, env: { PATH: process.env.PATH } }),
      ),
    );
    expect(fs.readFileSync(file, 'utf8')).toBe('45');
    expect(rows()).toEqual([]);
  }, 30_000);

  it('does not keep a transaction open while a task runs', async () => {
    const held = await holdLock(first);
    expect(first.db.inTransaction).toBe(false);
    second.db.pragma('busy_timeout = 0');
    expect(() => second.db.exec('CREATE TABLE other (id INTEGER); INSERT INTO other VALUES (1)')).not.toThrow();
    held.finish();
    await held.done();
  });

  it('releases the lock when a task throws', async () => {
    await expect(first.withLock('p', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(second.withLock('p', async () => 'next')).resolves.toBe('next');
  });

  it('returns the result even if the release fails, and releases it later', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(first.store, 'release').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    await expect(first.withLock('p', async () => 'done')).resolves.toBe('done');
    expect(rows()).toHaveLength(1);
    await expect(second.withLock('p', async () => 'next')).resolves.toBe('next');
    error.mockRestore();
  });

  it('takes over at once from a process that is gone', async () => {
    addRow({ pid: deadPid() });
    await expect(first.withLock.ifFree('p', async () => {})).resolves.toBe(true);
    expect(rows()).toEqual([]);
  });

  it('waits for a heartbeat to stop when it cannot check the process', async () => {
    addRow({ pid: deadPid(), host: 'another-machine' });
    await expect(first.withLock.ifFree('p', async () => {})).resolves.toBe(false);
    first.db.prepare('UPDATE work_lock SET seen_at = ?').run(Date.now() - first.store.STALE_MS);
    await expect(first.withLock.ifFree('p', async () => {})).resolves.toBe(true);
  });

  it('is not blocked forever by a new process with the pid of a crashed one', async () => {
    addRow({ seenAt: Date.now() - first.store.STALE_MS });
    await expect(first.withLock('p', async () => 'ran')).resolves.toBe('ran');
  });

  it('keeps a long task alive with a heartbeat', async () => {
    vi.useFakeTimers();
    const held = await holdLock(first);
    const start = Date.now();
    await vi.advanceTimersByTimeAsync(first.store.STALE_MS * 2);
    expect(rows()[0].seen_at).toBeGreaterThan(start + first.store.STALE_MS);
    await expect(second.withLock.ifFree('p', async () => {})).resolves.toBe(false);
    held.finish();
    await held.done();
  });

  it('tells a stalled holder that it lost the lock, and keeps the new holder', async () => {
    const stalled = await holdLock(first);
    first.db.prepare('UPDATE work_lock SET seen_at = 0').run();
    const next = await holdLock(second);
    expect(() => stalled.lock.renew()).toThrow(expect.objectContaining({ code: 'LOCK_LOST' }));
    stalled.finish();
    await stalled.done();
    expect(rows()).toHaveLength(1);
    expect(() => next.lock.renew()).not.toThrow();
    next.finish();
    await next.done();
  });

  it('skips a held lock with ifFree', async () => {
    const held = await holdLock(first);
    const task = vi.fn();
    await expect(second.withLock.ifFree('p', task)).resolves.toBe(false);
    expect(task).not.toHaveBeenCalled();
    held.finish();
    await held.done();
  });
});
