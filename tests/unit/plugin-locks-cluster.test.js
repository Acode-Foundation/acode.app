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
async function startWorker(env = {}) {
  const child = fork(WORKER, [copy.root], { cwd: copy.root, env: { ...ENV, ...env }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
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
const setStatus = (status) => db.prepare('UPDATE plugin SET status = ?').run(status);
const pluginStatus = () => db.prepare('SELECT status FROM plugin WHERE id = ?').get(ID).status;
const pendingScan = () => db.prepare("SELECT id FROM plugin_scan WHERE status = 'pending'").get().id;
const rowVersion = (id = ID) => db.prepare('SELECT version FROM plugin WHERE id = ?').get(id)?.version;
const scans = () => db.prepare("SELECT version, status FROM plugin_scan WHERE kind = 'update' ORDER BY id").all();
const backups = () => fs.readdirSync(path.join(copy.root, 'data/plugins')).filter((name) => name.endsWith('.previous'));
const heldLocks = () => db.prepare('SELECT name FROM work_lock').all();
async function zipVersion(id = ID) {
  const zip = await JSZip.loadAsync(fs.readFileSync(path.join(copy.root, `data/plugins/${id}.zip`)));
  return JSON.parse(await zip.file('plugin.json').async('string')).version;
}

/** A worker whose scanner answers with `recommendation`. With `status`, an admin gives the plugin that status during the scan. */
function startScanningWorker(recommendation, status) {
  const [scanner, script] = ['scanner', 'scanner.cjs'].map((name) => path.join(copy.root, name));
  const report = JSON.stringify({ schema_version: 2, verdict: { recommendation, complete: true }, recommendation });
  const review = `require('better-sqlite3')('data/db.sqlite3').prepare('UPDATE plugin SET status = ?').run(${status});`;
  fs.writeFileSync(script, `${status === undefined ? '' : review}\nconsole.log(${JSON.stringify(report)});\n`);
  // Not with node in the first line, because its path may contain a space.
  fs.writeFileSync(scanner, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
  return startWorker({ PLUGIN_SCANNER_BIN: scanner });
}

describe('the answer to an update', () => {
  const HIDDEN = [
    ['pending', 0, /not public yet.*admin approves/],
    ['rejected', 2, /not public yet.*admin approves/],
  ];

  it.each(HIDDEN)('says that a %s plugin is not public, also in the email about an API key', async (_case, status, message) => {
    setStatus(status);
    await workers[0].run('useApiKey', ID);
    const { status: code, body } = await workers[0].run('update', { id: ID, version: '2.0.0' });
    expect(code).toBe(200);
    // No `reasons`: the scan didn't hold this update, the plugin itself isn't approved.
    expect(body).toEqual({ message: expect.stringMatching(message), review: true });
    expect(rowVersion()).toBe('2.0.0');
    expect(scans()).toEqual([{ version: '2.0.0', status: 'applied' }]);
    expect(await workers[0].run('emails')).toContainEqual({
      subject: expect.stringMatching(/2\.0\.0 uploaded with an API key/),
      html: expect.stringMatching(message),
    });
  });

  it('says that a new plugin is not public', async () => {
    const { body } = await workers[0].run('create', { id: 'acode.other', version: '1.0.0' });
    expect(body).toEqual({ message: expect.stringMatching(/submitted.*not public yet.*admin approves/), review: true });
  });

  it('reports success without review when an approved plugin goes live', async () => {
    const worker = await startScanningWorker('pass');
    setStatus(1);
    await worker.run('useApiKey', ID);
    expect(await worker.run('update', { id: ID, version: '2.0.0' })).toEqual({ status: 200, body: { message: 'Plugin updated successfully' } });
    expect(rowVersion()).toBe('2.0.0');
    expect((await worker.run('emails')).at(-1).subject).toMatch(/2\.0\.0 published with an API key/);
  });

  it('does not call a finished update failed if the status cannot be read afterwards', async () => {
    const worker = await startScanningWorker('pass');
    setStatus(1);
    await worker.run('useApiKey', ID);
    await worker.run('statusCannotBeRead');
    expect(await worker.run('update', { id: ID, version: '2.0.0' })).toEqual({ status: 200, body: { message: 'Plugin updated successfully' } });
    expect(rowVersion()).toBe('2.0.0');
    expect((await worker.run('emails')).at(-1).subject).toMatch(/2\.0\.0 published with an API key/);
  });

  it('says that an update of an approved plugin was held by the scan, with the reasons', async () => {
    setStatus(1);
    const { body } = await workers[0].run('update', { id: ID, version: '2.0.0' });
    expect(body).toMatchObject({ message: expect.stringMatching(/submitted for review and will go live/), review: true, reasons: expect.any(Array) });
    expect(rowVersion()).toBe('1.0.0');
  });

  it.each([
    ['rejected', 2, 'pass', /was rejected/],
    ['rejected', 2, 'review', /submitted for review\. .*was rejected/],
    ['deleted', 3, 'pass', /was deleted/],
  ])('says that the plugin is hidden if it is %s during the scan (status %d, scan: %s)', async (_case, status, recommendation, message) => {
    setStatus(1);
    const worker = await startScanningWorker(recommendation, status);
    const { body } = await worker.run('update', { id: ID, version: '2.0.0' });
    expect(body).toMatchObject({ message: expect.stringMatching(message), review: true });
  });

  it.each([
    ['by a direct update', 0],
    ['once a held update is approved', 1],
  ])('saves the oldest version of the app that can run the plugin (%s)', async (_case, status) => {
    const stored = () => db.prepare('SELECT min_version_code FROM plugin').get().min_version_code;
    setStatus(status);
    await workers[0].run('update', { id: ID, version: '2.0.0', minVersionCode: 954 });
    if (status === 1) {
      expect(stored()).toBe(-1);
      await workers[0].run('review', pendingScan(), 'approve');
    }
    expect(stored()).toBe(954);
    // Left as it is by a plugin that doesn't name one.
    setStatus(0);
    await workers[0].run('update', { id: ID, version: '3.0.0' });
    expect(stored()).toBe(954);
    expect(await workers[0].run('update', { id: ID, version: '4.0.0', minVersionCode: '960' })).toMatchObject({ status: 400 });
  });

  it('warns that an upload with the same version only updates the details', async () => {
    setStatus(1);
    const { body } = await workers[0].run('update', { id: ID, version: '1.0.0', readme: 'New' });
    expect(body).toEqual({ message: 'Plugin updated successfully', warning: expect.stringMatching(/1\.0\.0.*only the details/) });
  });
});

describe('the review of a held update', () => {
  it('says that the plugin itself is hidden if it was rejected meanwhile', async () => {
    setStatus(1);
    await workers[0].run('update', { id: ID, version: '2.0.0' });
    setStatus(2);
    const { body } = await workers[0].run('review', pendingScan(), 'approve');
    expect(body.message).toMatch(/^Version 2\.0\.0 was approved\. .*was rejected/);
    expect(rowVersion()).toBe('2.0.0');
    expect(pluginStatus()).toBe(2);
    const { subject, html } = (await workers[0].run('emails')).at(-1);
    expect(subject).toBe('Plugin update approved');
    expect(html).toMatch(/was approved\. .*was rejected/);
  });

  it('is not needed any more after a newer upload went to a plugin that is not approved', async () => {
    setStatus(1);
    await workers[0].run('update', { id: ID, version: '2.0.0' });
    setStatus(2);
    await workers[0].run('update', { id: ID, version: '3.0.0' });
    expect(scans()).toEqual([
      { version: '2.0.0', status: 'superseded' },
      { version: '3.0.0', status: 'applied' },
    ]);
    expect(fs.readdirSync(path.join(copy.root, 'data/plugins/pending'))).toEqual([]);
  });
});

describe.each([
  ['the plugin page', 'setStatus', 'approve', 'reject'],
  ['the admin panel', 'setStatusInPanel', 1, 2],
])('approving a plugin on %s', (_page, command, approve, reject) => {
  /** The plugin as a page that is opened now gets it. */
  const openPage = () =>
    db
      .prepare("SELECT version, created_at, CASE status WHEN 0 THEN 'pending' WHEN 2 THEN 'rejected' ELSE 'deleted' END AS status_text FROM plugin")
      .get();
  const HAS_CHANGED = { status: 409, body: { error: expect.stringMatching(/has changed/) } };

  it('publishes what the admin reviewed', async () => {
    expect(await workers[0].run(command, ID, approve, openPage())).toMatchObject({ status: 200 });
    expect(pluginStatus()).toBe(1);
  });

  it.each([
    ['a newer version was uploaded', 0, () => workers[0].run('update', { id: ID, version: '2.0.0' })],
    ['another admin rejected the plugin', 2, () => workers[0].run(command, ID, reject)],
    ['its owner deleted the plugin', 3, () => setStatus(3)],
    [
      'the plugin was deleted for good and submitted again',
      0,
      async () => {
        await workers[0].run('remove', ID);
        await workers[0].run('create', { id: ID, version: '1.0.0' });
      },
    ],
  ])('refuses if %s after the page was opened, until it is opened again', async (_case, status, change) => {
    db.prepare("UPDATE plugin SET created_at = '2026-01-01 00:00:00'").run();
    const page = openPage();
    await change();
    expect(await workers[0].run(command, ID, approve, page)).toMatchObject(HAS_CHANGED);
    expect(pluginStatus()).toBe(status);
    expect(await workers[0].run(command, ID, approve, openPage())).toMatchObject({ status: 200 });
    expect(pluginStatus()).toBe(1);
  });

  it.each([
    ['the zip is replaced', 'swap', {}],
    ['the price is set on Google Play', 'sku', { price: 100 }],
  ])('refuses at once during an upload in another worker, also while %s', async (_case, step, changes) => {
    const [first, second] = [workers[0], await startWorker()];
    const uploading = await first.runUntil(step, 'update', { id: ID, version: '2.0.0', ...changes });
    expect(await second.run(command, ID, approve, openPage())).toMatchObject({ status: 409, body: { error: expect.stringMatching(/right now/) } });
    first.resume();
    expect(await uploading.result).toMatchObject({ status: 200, body: { review: true } });
    expect(pluginStatus()).toBe(0);
  });

  it('does not undo a rejection that comes at the same moment', async () => {
    const [first, second] = [workers[0], await startWorker()];
    const approving = await first.runUntil('compare', command, ID, approve, openPage());
    expect(await second.run(command, ID, reject)).toMatchObject({ status: 200 });
    first.resume();
    expect(await approving.result).toMatchObject({ status: 409 });
    expect(pluginStatus()).toBe(2);
  });

  it.each([['rejecting', reject], ...(command === 'setStatusInPanel' ? [['making it pending', 0]] : [])])(
    'keeps a deletion that the page did not show when %s',
    async (_case, status) => {
      const page = openPage();
      setStatus(3);
      for (const outdated of [page, undefined]) {
        expect(await workers[0].run(command, ID, status, outdated)).toMatchObject({
          status: 409,
          body: { error: expect.stringMatching(/was deleted/) },
        });
      }
      expect(pluginStatus()).toBe(3);
      // An admin who sees that it was deleted can bring it back for a review.
      expect(await workers[0].run(command, ID, status, openPage())).toMatchObject({ status: 200 });
      expect(pluginStatus()).toBe(status === 0 ? 0 : 2);
    },
  );

  it('refuses if the zip of a stopped upload cannot be put back', async () => {
    const second = await startWorker();
    await workers[0].runUntil('swap', 'update', { id: ID, version: '2.0.0' });
    await workers[0].kill();
    for (const name of backups()) fs.rmSync(path.join(copy.root, 'data/plugins', name));
    // The row has the version that the page shows, but the zip is the new one.
    expect([rowVersion(), await zipVersion()]).toEqual(['1.0.0', '2.0.0']);
    expect(await second.run(command, ID, approve, openPage())).toMatchObject({ status: 500 });
    expect(pluginStatus()).toBe(0);
  });

  it('needs what the page showed, and one plugin that exists', async () => {
    const page = openPage();
    for (const missing of [undefined, { ...page, version: undefined }, { ...page, status_text: undefined }, { ...page, created_at: undefined }]) {
      expect(await workers[0].run(command, ID, approve, missing)).toMatchObject({ status: 400 });
    }
    expect(await workers[0].run(command, 'acode.missing', approve, page)).toMatchObject({ status: 404 });
    await workers[0].run('create', { id: 'acode.other', version: '9.0.0' });
    expect(await workers[0].run(command, [ID, 'acode.other'], approve, page)).toMatchObject({ status: 400 });
    expect(db.prepare('SELECT DISTINCT status FROM plugin').all()).toEqual([{ status: 0 }]);
  });

  it('rejects at once, even during an upload', async () => {
    const second = await startWorker();
    const uploading = await workers[0].runUntil('swap', 'update', { id: ID, version: '2.0.0' });
    expect(await second.run(command, ID, reject)).toMatchObject({ status: 200 });
    expect(pluginStatus()).toBe(2);
    workers[0].resume();
    expect(await uploading.result).toMatchObject({ body: { message: expect.stringMatching(/was rejected/), review: true } });
  });
});

it('keeps running when the mail server refuses emails', async () => {
  const [worker] = workers;
  const page = () => db.prepare("SELECT version, created_at, iif(status = 1, 'approved', 'pending') AS status_text FROM plugin").get();
  await wait(100);
  const before = (await worker.run('emails')).length;
  await worker.run('refuseEmails');
  expect(await worker.run('setStatus', ID, 'approve', page())).toMatchObject({ status: 200 });
  expect(await worker.run('update', { id: ID, version: '2.0.0' })).toMatchObject({ status: 200, body: { review: true } });
  expect(await worker.run('setStatus', ID, 'reject', page())).toMatchObject({ status: 200 });
  // An unhandled rejection would have stopped the process by now, as in production.
  await wait(100);
  const subjects = (await worker.run('emails')).slice(before).map(({ subject }) => subject);
  expect(subjects.sort()).toEqual(['Plugin Approved', 'Plugin Rejected', 'Plugin update submitted for review', 'Plugin update waiting for review']);
});

describe('the reason of a rejection', () => {
  const REASON = 'Remove the <script> tag & "eval" from main.js.';
  const storedReason = () => db.prepare('SELECT status_change_message AS reason FROM plugin').get().reason;
  const page = () => ({ ...db.prepare('SELECT version, created_at FROM plugin').get(), status_text: 'rejected' });

  beforeEach(async () => {
    expect(await workers[0].run('setStatus', ID, 'reject', undefined, REASON)).toMatchObject({ status: 200 });
  });

  it('is kept for the profile of the developer as it was written, and escaped in the email', async () => {
    expect(storedReason()).toBe(REASON);
    const { html } = (await workers[0].run('emails')).at(-1);
    expect(html).toContain('Remove the &lt;script&gt; tag &amp; &quot;eval&quot; from main.js.');
    expect(html).not.toContain('<script>');
    // Still true after an update, until an admin looks at it again.
    await workers[0].run('update', { id: ID, version: '2.0.0' });
    expect(storedReason()).toBe(REASON);
  });

  const AGAIN = 'Rejected plugin waiting for approval again';
  const sentAgain = async () => (await workers[0].run('emails')).filter(({ subject }) => subject === AGAIN);

  it('goes to the admins once a new version is uploaded, and the plugin is pending again', async () => {
    await workers[0].run('update', { id: ID, version: '2.0.0' });
    expect(pluginStatus()).toBe(0);
    await vi.waitFor(async () => expect(await sentAgain()).toHaveLength(1));
    const [{ html }] = await sentAgain();
    expect(html).toContain('Version 2.0.0');
    expect(html).toContain('Remove the &lt;script&gt; tag');
    // It waits already, so further versions send nothing.
    await workers[0].run('update', { id: ID, version: '3.0.0' });
    await wait(200);
    expect(await sentAgain()).toHaveLength(1);
  });

  it('still counts after an upload with the same version, because the code is the same', async () => {
    await workers[0].run('update', { id: ID, version: '1.0.0', readme: 'New' });
    expect(pluginStatus()).toBe(2);
    await wait(200);
    expect(await sentAgain()).toEqual([]);
  });

  it('stays if an admin rejects the new version before the upload is finished', async () => {
    const { result } = await workers[0].runUntil('icon', 'update', { id: ID, version: '2.0.0' });
    expect(pluginStatus()).toBe(0);
    const other = await startWorker();
    await other.run('setStatus', ID, 'reject', undefined, 'Still wrong');
    workers[0].resume();
    await result;
    expect(pluginStatus()).toBe(2);
    expect(storedReason()).toBe('Still wrong');
  });

  it('does not bring back a plugin that is deleted during the scan', async () => {
    const worker = await startScanningWorker('pass', 3);
    await worker.run('update', { id: ID, version: '2.0.0' });
    expect(pluginStatus()).toBe(3);
  });

  it.each([
    ['approval on the page', 'setStatus', 'approve'],
    ['approval in the panel', 'setStatusInPanel', 1],
    ['change to pending', 'setStatusInPanel', 0],
    ['rejection without a reason', 'setStatus', 'reject'],
  ])('goes with a later %s', async (_case, command, status) => {
    expect(await workers[0].run(command, ID, status, page())).toMatchObject({ status: 200 });
    expect(storedReason()).toBeNull();
  });
});

it('does not take the name of a missing changelog file for the changelog', async () => {
  db.prepare("UPDATE plugin SET changelogs = 'Old'").run();
  await workers[0].run('update', { id: ID, version: '2.0.0', changelogs: 'CHANGELOG.md' });
  expect(db.prepare('SELECT version, changelogs FROM plugin').get()).toEqual({ version: '2.0.0', changelogs: 'Old' });
});

it('does not reject a plugin for an unknown status', async () => {
  setStatus(1);
  expect(await workers[0].run('setStatus', ID, 'approved')).toMatchObject({ status: 400 });
  expect(pluginStatus()).toBe(1);
});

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

  it('does not write the details of an older upload over a newer version', async () => {
    const [first, second] = [workers[0], await startWorker()];
    const publishing = await first.runUntil('swap', 'update', { id: ID, version: '2.0.0', readme: 'New' });
    const late = second.run('update', { id: ID, version: '1.0.0', readme: 'Old' });
    expect(await isSettled(late)).toBe(false);

    first.resume();
    expect(await publishing.result).toMatchObject({ status: 200 });
    expect(await late).toMatchObject({ status: 409 });
    expect(db.prepare('SELECT description FROM plugin').get().description).toBe('New');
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

it('compares the name and the price with the upload that finished before', async () => {
  const [first, second] = [workers[0], await startWorker()];
  const name = 'Right name';
  await first.run('update', { id: ID, version: '1.1.0', name, price: 100 });
  const typo = await first.runUntil('swap', 'update', { id: ID, version: '2.0.0', name: 'Typo name', price: 1000 });
  // It has been checked against version 1.1.0 already, and waits for the lock.
  const fixed = second.run('update', { id: ID, version: '3.0.0', name, price: 100 });
  expect(await isSettled(fixed)).toBe(false);
  first.resume();
  expect(await typo.result).toMatchObject({ status: 200 });
  expect(await fixed).toMatchObject({ status: 200 });
  expect(db.prepare('SELECT version, name, price FROM plugin').get()).toEqual({ version: '3.0.0', name, price: 100 });
  expect(await second.run('googleCalls')).toHaveLength(1);
});

it('does not change a price with an API key that was the same when the upload started', async () => {
  const [first, second] = [workers[0], await startWorker()];
  await first.run('update', { id: ID, version: '1.1.0', price: 100 });
  const website = await first.runUntil('swap', 'update', { id: ID, version: '2.0.0', price: 1000 });
  await second.run('useApiKey', ID);
  const ci = second.run('update', { id: ID, version: '3.0.0', price: 100 });
  expect(await isSettled(ci)).toBe(false);
  first.resume();
  await website.result;
  expect(await ci).toMatchObject({ status: 403, body: { error: expect.stringMatching(/Price changes/) } });
  expect(db.prepare('SELECT version, price FROM plugin').get()).toEqual({ version: '2.0.0', price: 1000 });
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
    setStatus(1);
    expect(await workers[0].run('update', { id: ID, version: '2.0.0' })).toMatchObject({ body: { review: true } });
    const approving = await workers[0].runUntil('swap', 'review', pendingScan(), 'approve');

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
    setStatus(1);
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

describe('the status of a developer', () => {
  const DEVELOPER = 2;
  const REASON = 'Copies of <b>one</b> plugin';
  const submit = (worker, id, version = '1.0.0') => worker.run('create', { id, version });
  const statusOf = (id) => db.prepare('SELECT status FROM plugin WHERE id = ?').get(id)?.status;

  beforeEach(() => {
    db.prepare("INSERT INTO user (id, name, email, password) VALUES (?, 'Other', 'other@example.com', 'x')").run(DEVELOPER);
  });

  /** A signed-in developer whose `plugins` are public, and whose uploads all pass the scan. */
  async function developer({ status, plugins = [] } = {}) {
    const worker = await startScanningWorker('pass');
    await worker.run('signInAs', DEVELOPER);
    for (const id of plugins) {
      expect(await submit(worker, id)).toMatchObject({ status: 200 });
      db.prepare('UPDATE plugin SET status = 1 WHERE id = ?').run(id);
    }
    if (status) expect(await worker.run('setDeveloperStatus', DEVELOPER, status, REASON)).toMatchObject({ status: 200, body: { status } });
    return worker;
  }

  /** More plugins of the developer that wait for their approval. */
  function addPending(count) {
    const insert = db.prepare("INSERT INTO plugin (id, sku, name, version, user_id, status) VALUES (?, ?, ?, '1.0.0', ?, 0)");
    for (let i = 1; i <= count; i++) insert.run(`other.waiting${i}`, `sku${i}`, `Waiting ${i}`, DEVELOPER);
  }

  it('lets five plugins wait for approval, and more once one is reviewed', async () => {
    const worker = await developer();
    addPending(3);
    expect(await submit(worker, 'other.one')).toMatchObject({ status: 200 });
    expect(await submit(worker, 'other.two')).toMatchObject({ status: 200 });
    expect(await submit(worker, 'other.three')).toMatchObject({ status: 409, body: { code: 'pending_limit' } });
    expect(statusOf('other.three')).toBeUndefined();

    // One that waits already can still be corrected.
    expect(await worker.run('update', { id: 'other.two', version: '1.0.1' })).toMatchObject({ status: 200 });
    db.prepare("UPDATE plugin SET status = 1 WHERE id = 'other.one'").run();
    expect(await submit(worker, 'other.three')).toMatchObject({ status: 200 });
  });

  it('counts plugins that two workers save at the same moment', async () => {
    const [first, second] = [await developer(), await startWorker()];
    await second.run('signInAs', DEVELOPER);
    addPending(4);
    const submitting = await first.runUntil('sku', 'create', { id: 'other.two', version: '1.0.0', price: 100 });
    expect(await submit(second, 'other.three')).toMatchObject({ status: 200 });
    first.resume();
    expect(await submitting.result).toMatchObject({ status: 409, body: { code: 'pending_limit' } });
    expect(statusOf('other.two')).toBeUndefined();
  });

  it('has no limit for admins', async () => {
    for (const n of [1, 2, 3, 4, 5, 6]) expect(await submit(workers[0], `acode.new${n}`)).toMatchObject({ status: 200 });
  });

  it('counts a new version of a rejected plugin as one that waits', async () => {
    const worker = await developer({ plugins: ['other.old'] });
    db.prepare("UPDATE plugin SET status = 2 WHERE id = 'other.old'").run();
    addPending(5);
    expect(await worker.run('update', { id: 'other.old', version: '2.0.0' })).toMatchObject({ status: 409, body: { code: 'pending_limit' } });
    expect(statusOf('other.old')).toBe(2);
    expect(rowVersion('other.old')).toBe('1.0.0');
  });

  it('counts rejected plugins that two workers send back for a review at the same moment', async () => {
    const first = await developer({ status: 'limited', plugins: ['other.one', 'other.two'] });
    const second = await startScanningWorker('pass');
    await second.run('signInAs', DEVELOPER);
    db.prepare("UPDATE plugin SET status = 2 WHERE id LIKE 'other.%'").run();

    // Its checks are done and its new zip is in place, but it is not pending yet.
    const updating = await first.runUntil('swap', 'update', { id: 'other.one', version: '2.0.0' });
    expect(await second.run('update', { id: 'other.two', version: '2.0.0' })).toMatchObject({ status: 200 });
    first.resume();
    expect(await updating.result).toMatchObject({ status: 409, body: { code: 'pending_limit' } });

    expect([statusOf('other.one'), statusOf('other.two')]).toEqual([2, 0]);
    // The refused one is as it was before.
    expect([rowVersion('other.one'), await zipVersion('other.one')]).toEqual(['1.0.0', '1.0.0']);
    expect(backups()).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM plugin_scan WHERE plugin_id = 'other.one' AND version = '2.0.0'").get().n).toBe(0);
  });

  /** What an admin does while an upload is busy. */
  const restrict = (status) =>
    db.prepare('INSERT INTO developer_status (user_id, status, reason, changed_by) VALUES (?, ?, ?, 1)').run(DEVELOPER, status, REASON);

  it('holds an update when the developer is limited while its price is set on Google Play', async () => {
    const worker = await developer({ plugins: ['other.live'] });
    const updating = await worker.runUntil('sku', 'update', { id: 'other.live', version: '2.0.0', price: 100 });
    restrict('limited');
    worker.resume();
    expect(await updating.result).toMatchObject({ status: 200, body: { review: true } });
    expect([rowVersion('other.live'), await zipVersion('other.live')]).toEqual(['1.0.0', '1.0.0']);
    expect(backups()).toEqual([]);

    expect(await workers[0].run('review', pendingScan(), 'approve')).toMatchObject({ status: 200 });
    expect([rowVersion('other.live'), await zipVersion('other.live')]).toEqual(['2.0.0', '2.0.0']);
  });

  it.each([
    ['a new version', '2.0.0', 'suspended', 'publishing_suspended'],
    ['new details', '1.0.0', 'suspended', 'publishing_suspended'],
    ['new details', '1.0.0', 'limited', 'review_required'],
  ])('refuses %s (%s) when the developer is %s while the price is set on Google Play', async (_what, version, status, code) => {
    const worker = await developer({ plugins: ['other.live'] });
    const updating = await worker.runUntil('sku', 'update', { id: 'other.live', version, price: 100 });
    restrict(status);
    worker.resume();
    expect(await updating.result).toMatchObject({ body: { code } });
    expect(db.prepare("SELECT version, price FROM plugin WHERE id = 'other.live'").get()).toEqual({ version: '1.0.0', price: null });
    expect(await zipVersion('other.live')).toBe('1.0.0');
  });

  it('refuses an update when the developer is suspended during the scan, and keeps the one that waits', async () => {
    const worker = await developer({ status: 'limited', plugins: ['other.live'] });
    await worker.run('update', { id: 'other.live', version: '1.1.0' });
    const waiting = pendingScan();

    const script = path.join(copy.root, 'scanner.cjs');
    const suspend = `require('better-sqlite3')('data/db.sqlite3').prepare("INSERT INTO developer_status (user_id, status, reason, changed_by) VALUES (${DEVELOPER}, 'suspended', 'x', 1)").run();`;
    fs.writeFileSync(script, `${suspend}\n${fs.readFileSync(script, 'utf8')}`);
    expect(await worker.run('update', { id: 'other.live', version: '1.2.0' })).toMatchObject({
      status: 403,
      body: { code: 'publishing_suspended' },
    });
    expect(pendingScan()).toBe(waiting);
  });

  it.each([
    ['limited', 1, 'review_required'],
    ['suspended', 1, 'publishing_suspended'],
    ['suspended', 0, 'publishing_suspended'],
    ['limited', 0, undefined],
    ['normal', 1, undefined],
  ])('answers a %s developer who changes the editor of a plugin with status %i', async (status, pluginStatus, code) => {
    const worker = await developer({ status, plugins: ['other.live'] });
    db.prepare("UPDATE plugin SET status = ?, supported_editor = 'all' WHERE id = 'other.live'").run(pluginStatus);
    expect((await worker.run('setEditor', 'other.live', 'cm')).body.code).toBe(code);
    expect(db.prepare("SELECT supported_editor AS editor FROM plugin WHERE id = 'other.live'").get().editor).toBe(code ? 'all' : 'cm');
  });

  it.each(['limited', 'suspended'])('does not let a %s developer transfer a plugin to another account', async (status) => {
    const worker = await developer({ status, plugins: ['other.live'] });
    expect(await worker.run('transfer', 'other.live', 'dev@example.com')).toMatchObject({
      status: 403,
      body: { code: 'transfer_restricted', error: expect.stringContaining(REASON) },
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM plugin_transfer_request').get().n).toBe(0);
  });

  it('refuses a transfer that was requested before the developer was limited, until they are normal again', async () => {
    const worker = await developer({ plugins: ['other.live'] });
    db.prepare("INSERT INTO user (id, name, email, password) VALUES (3, 'New', 'new@example.com', 'x')").run();
    const { status, body } = await worker.run('transfer', 'other.live', 'new@example.com');
    expect(status).toBe(200);
    await worker.run('setDeveloperStatus', DEVELOPER, 'limited', REASON);

    const owner = () => db.prepare("SELECT user_id FROM plugin WHERE id = 'other.live'").get().user_id;
    await worker.run('signInAs', 3);
    const refused = await worker.run('answerTransfer', body.requestId, 'accept');
    expect(refused).toMatchObject({ status: 409, body: { code: 'transfer_restricted' } });
    // The reason is not for the new owner.
    expect(refused.body.error).not.toContain(REASON);
    expect(owner()).toBe(DEVELOPER);

    await worker.run('setDeveloperStatus', DEVELOPER, 'normal', 'Fixed');
    expect(await worker.run('answerTransfer', body.requestId, 'accept')).toMatchObject({ status: 200 });
    expect(owner()).toBe(3);
  });

  it('publishes updates that pass the scan while it is normal', async () => {
    const worker = await developer({ plugins: ['other.live'] });
    expect(await worker.run('update', { id: 'other.live', version: '1.1.0' })).toMatchObject({ status: 200 });
    expect(rowVersion('other.live')).toBe('1.1.0');
  });

  it('holds every update of a limited developer until an admin approves it', async () => {
    const worker = await developer({ status: 'limited', plugins: ['other.live'] });
    const answer = await worker.run('update', { id: 'other.live', version: '1.1.0' });
    expect(answer).toMatchObject({ status: 200, body: { review: true, reasons: ['Every update of this developer needs a review'] } });
    expect([rowVersion('other.live'), await zipVersion('other.live')]).toEqual(['1.0.0', '1.0.0']);

    expect(await workers[0].run('review', pendingScan(), 'approve')).toMatchObject({ status: 200 });
    expect([rowVersion('other.live'), await zipVersion('other.live')]).toEqual(['1.1.0', '1.1.0']);
  });

  it('does not let a limited developer change the details of a public plugin without a review', async () => {
    const worker = await developer({ status: 'limited', plugins: ['other.live'] });
    const answer = await worker.run('update', { id: 'other.live', version: '1.0.0', name: 'Renamed' });
    expect(answer).toMatchObject({ status: 409, body: { code: 'review_required' } });
    expect(db.prepare("SELECT name FROM plugin WHERE id = 'other.live'").get().name).toBe('other.live');
  });

  it('lets one plugin of a limited developer wait', async () => {
    const worker = await developer({ status: 'limited' });
    expect(await submit(worker, 'other.one')).toMatchObject({ status: 200 });
    expect(await submit(worker, 'other.two')).toMatchObject({ status: 409, body: { code: 'pending_limit' } });
  });

  it('refuses all uploads of a suspended developer, also with an API key, and keeps the plugins public', async () => {
    const worker = await developer({ status: 'suspended', plugins: ['other.live'] });
    const refused = { status: 403, body: { code: 'publishing_suspended', error: expect.stringContaining(REASON) } };
    expect(await submit(worker, 'other.new')).toMatchObject(refused);
    expect(await worker.run('update', { id: 'other.live', version: '1.1.0' })).toMatchObject(refused);
    expect(statusOf('other.live')).toBe(1);

    await worker.run('useApiKey', 'other.live', DEVELOPER);
    expect(await worker.run('update', { id: 'other.live', version: '1.1.0' })).toMatchObject(refused);
  });

  it('works normally again after it is changed back, and keeps who changed it and why', async () => {
    const worker = await developer({ status: 'suspended', plugins: ['other.live'] });
    expect((await worker.run('users', { filter: 'restricted' })).body.users.map(({ id }) => id)).toEqual([DEVELOPER]);
    await worker.run('setDeveloperStatus', DEVELOPER, 'normal', 'Fixed');
    expect(await worker.run('update', { id: 'other.live', version: '1.1.0' })).toMatchObject({ status: 200 });

    expect((await worker.run('users', { filter: 'restricted' })).body.users).toEqual([]);
    const { users } = (await worker.run('users', { email: 'other@example.com' })).body;
    expect(users[0].developer_status).toMatchObject({ status: 'normal', reason: 'Fixed', changedBy: 'Dev' });
    expect(db.prepare('SELECT user_id, status, reason, changed_by FROM developer_status ORDER BY id').all()).toEqual([
      { user_id: DEVELOPER, status: 'suspended', reason: REASON, changed_by: 1 },
      { user_id: DEVELOPER, status: 'normal', reason: 'Fixed', changed_by: 1 },
    ]);
  });

  it('is emailed to the developer with the escaped reason', async () => {
    const worker = await developer({ status: 'suspended' });
    const email = (await worker.run('emails')).find(({ subject }) => subject === 'Your plugin publishing is suspended');
    expect(email.html).toContain('Copies of &lt;b&gt;one&lt;/b&gt; plugin');
  });

  it('needs a known status, a reason and an account that is not an admin', async () => {
    const [worker] = workers;
    expect(await worker.run('setDeveloperStatus', DEVELOPER, 'banned', REASON)).toMatchObject({ status: 400 });
    expect(await worker.run('setDeveloperStatus', DEVELOPER, 'limited', '  ')).toMatchObject({ status: 400 });
    expect(await worker.run('setDeveloperStatus', DEVELOPER, 'limited', 'x'.repeat(501))).toMatchObject({ status: 400 });
    expect(await worker.run('setDeveloperStatus', 1, 'suspended', REASON)).toMatchObject({ status: 400 });
    expect(await worker.run('setDeveloperStatus', 99, 'suspended', REASON)).toMatchObject({ status: 404 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM developer_status').get().n).toBe(0);
  });
});
