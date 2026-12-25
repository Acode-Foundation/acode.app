import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import JSZip from 'jszip';
import serverCopy from './fixtures/serverCopy.cjs';

vi.setConfig({ testTimeout: 15_000, hookTimeout: 15_000 });

const WORKER = path.resolve(import.meta.dirname, 'fixtures/pluginWorker.cjs');
const ID = 'acode.test';
// Nothing else is inherited. The server adds this account, with id 1, to its new database.
const ENV = {
  PATH: process.env.PATH,
  ADMIN_NAME: 'Dev',
  ADMIN_EMAIL: 'dev@example.com',
  ADMIN_GITHUB: 'dev',
  ADMIN_WEBSITE: 'https://example.com',
  ADMIN_PASSWORD: 'test',
  // Without a scanner, updates to approved plugins wait for review.
  PLUGIN_SCANNER_BIN: '/nonexistent/plugin_scanner',
};
let copy;
let db;
let workers;

beforeEach(async () => {
  copy = serverCopy();
  workers = [];
  const worker = await startWorker();
  db = new Database(path.join(copy.root, 'data/db.sqlite3'));
  expect(await worker.run('create', { id: ID, version: '1.0.0' })).toMatchObject({ status: 200 });
});

afterEach(async () => {
  await Promise.all(workers.map((worker) => worker.kill()));
  db?.close();
  copy.remove();
});

/** A separate process with its own database connection, like a pm2 cluster worker. */
async function startWorker() {
  const child = fork(WORKER, [copy.root], { cwd: copy.root, env: ENV, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      output += chunk;
    });
  }
  const calls = new Map();
  let lastCall = 0;
  let onPause;
  child.on('message', (message) => {
    if (message.paused) onPause?.(message.paused);
    const call = calls.get(message.id);
    if (!call) return;
    calls.delete(message.id);
    if (message.error) call.reject(new Error(message.error));
    else call.resolve(message.result);
  });

  child.on('exit', () => {
    for (const { reject } of calls.values()) reject(new Error(`The worker stopped:\n${output}`));
    calls.clear();
  });

  const worker = {
    run: (command, ...args) =>
      new Promise((resolve, reject) => {
        const id = ++lastCall;
        calls.set(id, { resolve, reject });
        child.send({ id, command, args }, (error) => error && reject(error));
      }),
    /** Runs a command until it reaches `step`; `result` settles once it is resumed. */
    async runUntil(step, command, ...args) {
      await worker.run('pauseAt', step);
      const paused = new Promise((resolve) => {
        onPause = resolve;
      });
      const result = worker.run(command, ...args);
      // Tests that stop the worker never look at the result.
      result.catch(() => {});
      await Promise.race([
        paused,
        result.then((value) => {
          throw new Error(`Finished without reaching ${step}: ${JSON.stringify(value)}\n${output}`);
        }),
      ]);
      return { result };
    },
    resume: () => child.send('resume'),
    async kill() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    },
  };
  workers.push(worker);
  const first = await Promise.race([once(child, 'message'), once(child, 'exit').then(() => null)]);
  if (first?.[0] !== 'ready') throw new Error(`Worker did not start:\n${output}`);
  return worker;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isSettled = (promise) => Promise.race([promise.then(() => true), wait(700).then(() => false)]);
const rowVersion = (id = ID) => db.prepare('SELECT version FROM plugin WHERE id = ?').get(id)?.version;
const scans = () => db.prepare("SELECT version, status FROM plugin_scan WHERE kind = 'update' ORDER BY id").all();
const backups = () => fs.readdirSync(path.join(copy.root, 'data/plugins')).filter((name) => name.endsWith('.previous'));
const heldLocks = () => db.prepare('SELECT name FROM work_lock').all();
async function zipVersion(id = ID) {
  const zip = await JSZip.loadAsync(fs.readFileSync(path.join(copy.root, `data/plugins/${id}.zip`)));
  return JSON.parse(await zip.file('plugin.json').async('string')).version;
}

describe('plugin publishes in two workers', () => {
  it('waits for the other worker, so the zip and the row stay in step', async () => {
    const [first, second] = [workers[0], await startWorker()];
    const publishing = await first.runUntil('swap', 'update', { id: ID, version: '2.0.0' });
    const next = second.run('update', { id: ID, version: '3.0.0' });
    expect(await isSettled(next)).toBe(false);

    first.resume();
    expect(await publishing.result).toMatchObject({ status: 200 });
    expect(await next).toMatchObject({ status: 200 });

    expect(rowVersion()).toBe('3.0.0');
    expect(await zipVersion()).toBe('3.0.0');
    expect(scans()).toEqual([
      { version: '2.0.0', status: 'applied' },
      { version: '3.0.0', status: 'applied' },
    ]);
    expect(backups()).toEqual([]);
    expect(heldLocks()).toEqual([]);
  });

  it('does not delete a plugin while another worker publishes it', async () => {
    const [first, second] = [workers[0], await startWorker()];
    const publishing = await first.runUntil('swap', 'update', { id: ID, version: '2.0.0' });
    const removal = second.run('remove', ID);
    expect(await isSettled(removal)).toBe(false);
    expect(rowVersion()).toBe('1.0.0');

    first.resume();
    expect(await publishing.result).toMatchObject({ status: 200 });
    expect(await removal).toMatchObject({ status: 200 });
    expect(rowVersion()).toBeUndefined();
    expect(fs.existsSync(path.join(copy.root, `data/plugins/${ID}.zip`))).toBe(false);
  });

  it('lets a worker publish another plugin meanwhile', async () => {
    const [first, second] = [workers[0], await startWorker()];
    await second.run('create', { id: 'acode.other', version: '1.0.0' });
    const publishing = await first.runUntil('swap', 'update', { id: ID, version: '2.0.0' });
    expect(await second.run('update', { id: 'acode.other', version: '1.1.0' })).toMatchObject({ status: 200 });
    first.resume();
    await publishing.result;
  });
});

describe('a worker starting', () => {
  it('leaves a plugin alone while another worker publishes it', async () => {
    const publishing = await workers[0].runUntil('swap', 'update', { id: ID, version: '2.0.0' });
    const starting = await startWorker();
    await starting.run('start');

    expect(scans()).toEqual([{ version: '2.0.0', status: 'publishing' }]);
    expect(backups()).toHaveLength(1);
    expect(await zipVersion()).toBe('2.0.0');

    workers[0].resume();
    expect(await publishing.result).toMatchObject({ status: 200 });
    await starting.run('startFinished');
    expect(rowVersion()).toBe('2.0.0');
    expect(await zipVersion()).toBe('2.0.0');
    expect(scans()).toEqual([{ version: '2.0.0', status: 'applied' }]);
    expect(backups()).toEqual([]);
  });

  it('leaves an update alone while another worker approves it', async () => {
    db.prepare('UPDATE plugin SET status = 1').run();
    expect(await workers[0].run('update', { id: ID, version: '2.0.0' })).toMatchObject({ body: { review: true } });
    const { id: scanId } = db.prepare("SELECT id FROM plugin_scan WHERE status = 'pending'").get();
    const approving = await workers[0].runUntil('swap', 'review', scanId, 'approve');

    const starting = await startWorker();
    await starting.run('start');
    expect(scans()).toEqual([{ version: '2.0.0', status: 'approving' }]);
    expect(await zipVersion()).toBe('2.0.0');

    workers[0].resume();
    expect(await approving.result).toMatchObject({ status: 200 });
    await starting.run('startFinished');
    expect(rowVersion()).toBe('2.0.0');
    expect(await zipVersion()).toBe('2.0.0');
    expect(scans()).toEqual([{ version: '2.0.0', status: 'approved' }]);
  });

  it('settles the publish of a crashed worker at once', async () => {
    await workers[0].runUntil('swap', 'update', { id: ID, version: '2.0.0' });
    await workers[0].kill();
    expect(await zipVersion()).toBe('2.0.0');

    await (await startWorker()).run('start');
    expect(rowVersion()).toBe('1.0.0');
    expect(await zipVersion()).toBe('1.0.0');
    expect(scans()).toEqual([]);
    expect(backups()).toEqual([]);
    expect(heldLocks()).toEqual([]);
  });

  it('settles a publish it skipped if that worker crashes later', async () => {
    await workers[0].runUntil('swap', 'update', { id: ID, version: '2.0.0' });
    const starting = await startWorker();
    await starting.run('start');
    await workers[0].kill();
    await starting.run('startFinished');
    expect(await zipVersion()).toBe('1.0.0');
    expect(scans()).toEqual([]);
  });
});

describe('a worker that stopped while publishing', () => {
  it('is cleaned up by the next worker that publishes the plugin, without a restart', async () => {
    const second = await startWorker();
    await workers[0].runUntil('swap', 'update', { id: ID, version: '2.0.0' });
    await workers[0].kill();

    expect(await second.run('update', { id: ID, version: '2.0.0' })).toMatchObject({ status: 200 });
    expect(rowVersion()).toBe('2.0.0');
    expect(await zipVersion()).toBe('2.0.0');
    expect(scans()).toEqual([{ version: '2.0.0', status: 'applied' }]);
    expect(backups()).toEqual([]);
  });

  it('cannot undo the work of the worker that took over, if it was only stalled', async () => {
    const second = await startWorker();
    const stalled = await workers[0].runUntil('swap', 'update', { id: ID, version: '2.0.0' });
    db.prepare('UPDATE work_lock SET seen_at = 0').run();
    expect(await second.run('update', { id: ID, version: '3.0.0' })).toMatchObject({ status: 200 });

    workers[0].resume();
    expect(await stalled.result).toMatchObject({ status: 500 });
    expect(rowVersion()).toBe('3.0.0');
    expect(await zipVersion()).toBe('3.0.0');
    expect(scans()).toEqual([{ version: '3.0.0', status: 'applied' }]);
  });
});

describe('a worker that lost its lock while stalled', () => {
  const loseLock = () => db.prepare('UPDATE work_lock SET seen_at = 0').run();

  it('does not delete the files of a new plugin with the same id', async () => {
    db.prepare('UPDATE plugin SET status = 1').run();
    expect(await workers[0].run('update', { id: ID, version: '2.0.0' })).toMatchObject({ body: { review: true } });
    const second = await startWorker();
    const removal = await workers[0].runUntil('discard', 'remove', ID);
    loseLock();
    expect(await second.run('create', { id: ID, version: '5.0.0' })).toMatchObject({ status: 200 });

    workers[0].resume();
    expect(await removal.result).toMatchObject({ status: 500 });
    expect(rowVersion()).toBe('5.0.0');
    expect(await zipVersion()).toBe('5.0.0');
    expect(fs.existsSync(path.join(copy.root, `data/icons/${ID}.png`))).toBe(true);
  });

  it('does not overwrite a newer price on Google Play', async () => {
    const second = await startWorker();
    for (const worker of [workers[0], second]) await worker.run('playIsUp');
    const stalled = await workers[0].runUntil('sku', 'update', { id: ID, version: '2.0.0', price: 100 });
    loseLock();
    expect(await second.run('update', { id: ID, version: '3.0.0', price: 200 })).toMatchObject({ status: 200 });
    expect(await second.run('patches')).toEqual(['200', '200']);

    workers[0].resume();
    expect(await stalled.result).toMatchObject({ status: 500 });
    expect(await workers[0].run('patches')).toEqual([]);
    expect(db.prepare('SELECT price FROM plugin WHERE id = ?').get(ID).price).toBe(200);
  });
});

describe('plugin ids with the same SKU', () => {
  // Their 32-bit hashes collide.
  const [ONE, TWO] = ['acode.an', 'acode.c0'];

  it('accepts only one of two submitted to different workers at once', async () => {
    const [first, second] = [workers[0], await startWorker()];
    const submitting = await first.runUntil('sku', 'create', { id: ONE, version: '1.0.0', price: 100 });
    const other = second.run('create', { id: TWO, version: '1.0.0', price: 200 });
    expect(await isSettled(other)).toBe(false);

    first.resume();
    expect(await submitting.result).toMatchObject({ status: 200 });
    expect(await other).toMatchObject({ status: 400 });
    expect(await second.run('googleCalls')).toEqual([]);
    expect(db.prepare('SELECT id FROM plugin WHERE id IN (?, ?)').all(ONE, TWO)).toEqual([{ id: ONE }]);
  });

  it('submits an id once when two workers get it together', async () => {
    const [first, second] = [workers[0], await startWorker()];
    const submitting = await first.runUntil('sku', 'create', { id: ONE, version: '1.0.0', price: 100 });
    const other = second.run('create', { id: ONE, version: '1.0.0', price: 200 });
    expect(await isSettled(other)).toBe(false);
    first.resume();
    expect(await submitting.result).toMatchObject({ status: 200 });
    expect(await other).toMatchObject({ status: 400, body: { error: `Plugin "${ONE}" already exists.` } });
    // The price of the refused upload must not reach Google Play.
    expect(await second.run('googleCalls')).toEqual([]);
  });

  it('does not stop a worker from starting when the database already has duplicates', async () => {
    const insert = db.prepare("INSERT INTO plugin (id, sku, name, version, user_id) VALUES (?, 'plugin_same', ?, '1.0.0', 1)");
    for (const id of ['acode.dup1', 'acode.dup2']) insert.run(id, id);
    const starting = await startWorker();
    await starting.run('start');
    expect(await starting.run('update', { id: ID, version: '2.0.0' })).toMatchObject({ status: 200 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM plugin WHERE sku = 'plugin_same'").get().n).toBe(2);
  });
});
