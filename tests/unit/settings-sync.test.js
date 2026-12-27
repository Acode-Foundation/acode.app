import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express from 'express';

const loadWithDb = require('./fixtures/loadWithDb.cjs');
const defaults = require('../../server/settingsDictionaries/1.json');
const { decode, encode, getDictionary } = require('../../server/lib/settingsCodec');
const { applyChanges, LIMITS } = require('../../server/lib/settingsDocument');
const loginIndex = require('../../server/migrations/023_add_login_token_index');

const PRO = 7;
const FREE = 8;
const MINUTE = 60 * 1000;

let dir;
let dbFile;
let worker;
let server;
let url;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-sync-'));
  dbFile = path.join(dir, 'db.sqlite3');
  worker = startWorker();
  worker.db.exec(`
    INSERT INTO user (id, name, email, password, acode_pro) VALUES
      (${PRO}, 'Pro', 'pro@example.com', '', 1), (${FREE}, 'Free', 'free@example.com', '', 0);
    INSERT INTO login (user_id, token, type, expired_at) VALUES
      (${PRO}, 'pro', 'app', '2999-01-01'), (${PRO}, 'web', 'web', '2999-01-01'), (${PRO}, 'expired', 'app', '2020-01-01'),
      (${FREE}, 'free', 'app', '2999-01-01');`);

  const app = express();
  app.use(cookieParser());
  app.use('/api/settings-sync', worker.load('apis/settingsSync.js'));
  app.use(worker.load('lib/errorHandler.js'));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  url = `http://127.0.0.1:${server.address().port}/api/settings-sync`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise((resolve) => server.close(resolve));
  worker.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('storage', () => {
  it('stores the settings of a typical user in a few hundred bytes', () => {
    const typical = structuredClone(defaults);
    Object.assign(typical.settings, { appTheme: 'ocean', fontSize: '14px', tabSize: 4, formatter: { javascript: 'prettier' } });
    const json = JSON.stringify(typical);
    const stored = encode(json);
    expect(json.length).toBeGreaterThan(25_000);
    expect(stored.content.length).toBeLessThan(200);
    expect(decode(stored)).toBe(json);
  });

  it('can still read what was stored before, so a dictionary must never change', () => {
    expect(crypto.createHash('sha256').update(getDictionary(1)).digest('hex')).toBe(
      '1a166042dbd8a7d76b0d213f93583c09dcd6f65376d8a66a04087ac87688a2ee',
    );
    expect(JSON.parse(decode({ dictionary: 1, content: Buffer.from('KLUv/WRmY20AAAg0AgCGIdglWxpZMSBYuo4O', 'base64') }))).toEqual({
      settings: { ...defaults.settings, tabSize: 4 },
      keyBindings: defaults.keyBindings,
    });
  });

  it('refuses damaged content', () => {
    const { dictionary, content } = encode(JSON.stringify(defaults));
    content[content.length - 1] ^= 1;
    expect(() => decode({ dictionary, content })).toThrow();
  });

  it('finds sessions by an index', () => {
    loginIndex.up(worker.db);
    const [{ detail }] = worker.db.prepare("EXPLAIN QUERY PLAN SELECT * FROM login WHERE token = 'pro'").all();
    expect(detail).toContain('idx_login_token');
  });
});

describe('access', () => {
  it.each([
    ['no session', '', 401],
    ['an unknown token', 'made-up', 401],
    ['an expired session', 'expired', 401],
    ['a website session', 'web', 403],
    ['an account without Pro', 'free', 403],
  ])('refuses %s', async (_label, token, status) => {
    for (const [method, route] of [
      ['GET', ''],
      ['PATCH', ''],
      ['GET', '/history'],
      ['GET', '/history/1'],
    ]) {
      expect((await request(method, route, { token, body: method === 'PATCH' ? upload({ tabSize: 4 }) : undefined })).status).toBe(status);
    }
    expect(count('user_settings')).toBe(0);
  });

  it('keeps the settings when Pro ends, and lets them be deleted', async () => {
    const { revision } = (await save(0, { tabSize: 4 })).body;
    worker.db.prepare('UPDATE user SET acode_pro = 0 WHERE id = ?').run(PRO);
    expect((await request('GET')).status).toBe(403);
    worker.db.prepare('UPDATE user SET acode_pro = 1 WHERE id = ?').run(PRO);
    expect((await request('GET')).body.revision).toBe(revision);
    worker.db.prepare('UPDATE user SET acode_pro = 0 WHERE id = ?').run(PRO);
    expect((await request('DELETE')).status).toBe(204);
    expect(worker.db.prepare('SELECT content FROM user_settings').pluck().all()).toEqual([null]);
  });

  it('refuses requests for another account than the one that is signed in', async () => {
    const { revision } = (await save(0, { tabSize: 4 })).body;
    for (const user of [FREE, 0, '', 'abc', null]) {
      for (const [method, route] of [
        ['GET', ''],
        ['PATCH', ''],
        ['DELETE', ''],
        ['GET', '/history'],
        ['GET', `/history/${revision}`],
      ]) {
        const { status, body } = await request(method, route, { user, body: method === 'PATCH' ? upload({ tabSize: 8 }, revision) : undefined });
        expect({ status, body }).toEqual({ status: 412, body: { error: 'Another account is signed in.' } });
      }
    }
    expect((await request('GET')).body).toEqual({ revision, data: { settings: { tabSize: 4 }, keyBindings: {} } });
  });

  it('keeps accounts apart', async () => {
    worker.db.prepare('UPDATE user SET acode_pro = 1 WHERE id = ?').run(FREE);
    await save(0, { tabSize: 4 });
    expect((await request('GET', '', { token: 'free' })).body).toEqual({ revision: 0, data: null });
  });
});

describe('sync', () => {
  it('starts empty and returns what was saved', async () => {
    expect((await request('GET')).body).toEqual({ revision: 0, data: null });
    const { status, body } = await request('PATCH', '', {
      body: { baseRevision: 0, changes: { settings: { set: defaults.settings }, keyBindings: { set: defaults.keyBindings } } },
    });
    expect(status).toBe(200);
    expect((await request('GET')).body).toEqual({ revision: body.revision, data: defaults });
    expect((await request('GET', `?revision=${body.revision}`)).body).toEqual({ revision: body.revision, unchanged: true });
  });

  it('keeps settings it does not know and those that a change does not mention', async () => {
    const future = { nested: [1, { deep: null }], text: 'नमस्ते 👋' };
    const first = await save(0, { futureSetting: future, 'com.example.plugin': { on: true }, tabSize: 2 });
    await save(first.body.revision, { tabSize: 4 });
    expect((await request('GET')).body.data.settings).toEqual({ futureSetting: future, 'com.example.plugin': { on: true }, tabSize: 4 });
  });

  it('removes only what it is told to', async () => {
    const { body } = await save(0, { a: 1, b: 2 });
    await request('PATCH', '', { body: { baseRevision: body.revision, changes: { settings: { remove: ['a', 'missing'] } } } });
    expect((await request('GET')).body.data.settings).toEqual({ b: 2 });
  });

  it('does not write when nothing changes', async () => {
    const { revision } = (await save(0, { tabSize: 4 })).body;
    expect((await save(revision, { tabSize: 4 })).body).toEqual({ revision });
  });

  it('answers an outdated device with the current settings instead of overwriting them', async () => {
    const { revision } = (await save(0, { tabSize: 4 })).body;
    const latest = (await save(revision, { tabSize: 8 })).body.revision;
    for (const base of [0, revision, latest + 1]) {
      const { status, body } = await save(base, { tabSize: 2 });
      expect(status).toBe(409);
      expect(body).toMatchObject({ revision: latest, data: { settings: { tabSize: 8 } } });
    }
    expect((await request('GET')).body.data.settings.tabSize).toBe(8);
  });

  it('lets only one of two cluster workers replace the same revision', () => {
    const other = startWorker();
    const entity = worker.load('entities/userSettings.js');
    const otherEntity = other.load('entities/userSettings.js');
    try {
      expect(entity.replace(PRO, undefined, encode('{"first":1}'))).toBeGreaterThan(0);
      expect(otherEntity.replace(PRO, undefined, encode('{"second":1}'))).toBeNull();
      const [seen, seenByOther] = [entity.find(PRO), otherEntity.find(PRO)];
      expect(otherEntity.replace(PRO, seenByOther, encode('{"third":1}'))).toBeGreaterThan(seen.revision);
      expect(entity.replace(PRO, seen, encode('{"fourth":1}'))).toBeNull();
      expect(decode(entity.find(PRO))).toBe('{"third":1}');
    } finally {
      other.db.close();
    }
  });

  it('does not repeat revisions after a deletion, even if the clock goes back', async () => {
    const { revision } = (await save(0, { tabSize: 4 })).body;
    vi.spyOn(Date, 'now').mockReturnValue(revision - MINUTE);
    await request('DELETE');
    const deleted = (await request('GET', `?revision=${revision}`)).body;
    expect(deleted).toEqual({ revision: revision + 1, data: null });
    await request('DELETE');
    expect((await request('GET')).body).toEqual(deleted);

    for (const outdated of [0, revision]) {
      const { status, body } = await save(outdated, { tabSize: 8 });
      expect(status).toBe(409);
      expect(body).toMatchObject(deleted);
    }
    expect((await save(deleted.revision, { tabSize: 2 })).body.revision).toBe(revision + 2);
    expect((await request('GET')).body.data.settings).toEqual({ tabSize: 2 });
    expect((await request('GET', '/history')).body.versions).toEqual([]);
  });

  it('saves nothing for an account that is deleted while its upload arrives', async () => {
    const body = JSON.stringify(upload({ tabSize: 4 }));
    const { status } = await new Promise((resolve, reject) => {
      const upload = http.request(
        `${url}?user=${PRO}`,
        { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-auth-token': 'pro' } },
        (res) => {
          res.resume();
          resolve({ status: res.statusCode });
        },
      );
      upload.on('error', reject);
      upload.write(body.slice(0, 10));
      setTimeout(async () => {
        await worker.load('entities/user.js').delete(['id', PRO]);
        upload.end(body.slice(10));
      }, 100);
    });
    expect(status).toBe(403);
    expect(count('user_settings')).toBe(0);
  });
});

describe('earlier versions', () => {
  it('keeps the first upload even if it is replaced right away', async () => {
    const first = (await save(0, { tabSize: 4 })).body.revision;
    await save(first, { tabSize: 2 });
    expect((await request('GET', '/history')).body.versions.map(({ revision }) => revision)).toEqual([first]);
    expect((await request('GET', `/history/${first}`)).body.data.settings).toEqual({ tabSize: 4 });
  });

  it('keeps versions while settings change all the time, but at most one in 10 minutes', async () => {
    const clock = vi.spyOn(Date, 'now');
    const start = Date.now();
    let revision = 0;
    for (let i = 0; i <= 10; i++) {
      clock.mockReturnValue(start + i * 4 * MINUTE);
      revision = (await save(revision, { tabSize: i })).body.revision;
    }
    const { versions } = (await request('GET', '/history')).body;
    expect(versions.map((version) => (version.revision - start) / MINUTE)).toEqual([36, 24, 12, 0]);
  });

  it('keeps settled versions, but not every step of a change', async () => {
    const clock = vi.spyOn(Date, 'now');
    const start = Date.now();
    const at = (minutes) => clock.mockReturnValue(start + minutes * MINUTE);

    at(0);
    const first = (await save(0, { tabSize: 4 })).body.revision;
    at(30);
    const reset = (await save(first, { tabSize: 2 })).body.revision;
    at(31);
    const step = (await save(reset, { tabSize: 3 })).body.revision;
    at(32);
    const last = (await save(step, { tabSize: 5 })).body.revision;
    at(60);
    await save(last, { tabSize: 6 });

    const { versions } = (await request('GET', '/history')).body;
    expect(versions).toEqual([last, reset, first].map((revision) => ({ revision, savedAt: new Date(revision).toISOString() })));
    expect((await request('GET', `/history/${first}`)).body).toEqual({ revision: first, data: { settings: { tabSize: 4 }, keyBindings: {} } });
    for (const missing of [step, 'abc', '-1']) expect((await request('GET', `/history/${missing}`)).status).toBe(404);
  });

  it('keeps only the newest ones, and deletes them with the settings', async () => {
    const clock = vi.spyOn(Date, 'now');
    const start = Date.now();
    let revision = 0;
    for (let i = 0; i < 25; i++) {
      clock.mockReturnValue(start + i * 11 * MINUTE);
      revision = (await save(revision, { tabSize: i })).body.revision;
    }
    const { versions } = (await request('GET', '/history')).body;
    expect(versions).toHaveLength(20);
    expect(versions[0].revision).toBe(start + 23 * 11 * MINUTE);
    await request('DELETE');
    expect(count('user_settings_history')).toBe(0);
  });
});

describe('validation', () => {
  it.each([
    ['no body', undefined],
    ['a list', []],
    ['no base revision', { changes: {} }],
    ['a negative base revision', { baseRevision: -1, changes: {} }],
    ['a base revision as text', { baseRevision: '0', changes: {} }],
    ['no changes', { baseRevision: 0 }],
    ['an unknown section', { baseRevision: 0, changes: { files: { set: { a: 1 } } } }],
    ['a section that is a list', { baseRevision: 0, changes: { settings: [] } }],
    ['an unknown operation', { baseRevision: 0, changes: { settings: { replace: {} } } }],
    ['a list to set', { baseRevision: 0, changes: { settings: { set: [1] } } }],
    ['an object to remove', { baseRevision: 0, changes: { settings: { remove: { a: 1 } } } }],
    ['a removed name that is not text', { baseRevision: 0, changes: { settings: { remove: [1] } } }],
    ['a setting set and removed', { baseRevision: 0, changes: { settings: { set: { a: 1 }, remove: ['a'] } } }],
    ['an empty name', upload({ '': 1 })],
    ['a long name', upload({ ['a'.repeat(129)]: 1 })],
    ['a name with a control character', upload({ 'a\nb': 1 })],
  ])('refuses %s', async (_label, body) => {
    expect((await request('PATCH', '', { body })).status).toBe(400);
    expect(count('user_settings')).toBe(0);
  });

  it.each([
    ['broken JSON', '{"baseRevision":0,"secret'],
    ['a prototype as setting', '{"baseRevision":0,"changes":{"settings":{"set":{"__proto__":{"a":1}}}}}'],
    ['a prototype inside a setting', '{"baseRevision":0,"changes":{"settings":{"set":{"a":{"__proto__":{"b":1}}}}}}'],
    ['a number that would be lost', '{"baseRevision":0,"changes":{"settings":{"set":{"a":[1e999]}}}}'],
    ['endless nesting', `{"baseRevision":0,"changes":{"settings":{"set":{"a":${'['.repeat(50_000)}${']'.repeat(50_000)}}}}}`],
  ])('refuses %s', async (_label, raw) => {
    const log = vi.spyOn(console, 'error');
    expect((await request('PATCH', '', { raw })).status).toBe(400);
    expect(log).not.toHaveBeenCalled();
  });

  it('refuses files hidden in settings, and names the setting', async () => {
    const file = crypto.randomBytes(60 * 1024).toString('base64');
    const { status, body } = await save(0, { tabSize: 4, 'my.files': file });
    expect(status).toBe(413);
    expect(body.key).toBe('settings.my.files');
    expect(body.error).not.toContain('my.files');
  });

  it.each([
    ['as JSON', 'a'.repeat(200_000), 'b'.repeat(70_000)],
    ['once compressed', crypto.randomBytes(20_000).toString('base64'), crypto.randomBytes(15_000).toString('base64')],
  ])('names a setting that was sent, not a larger stored one, when both are too large %s', async (_label, stored, added) => {
    const { revision } = (await save(0, { stored })).body;
    const { status, body } = await save(revision, { tabSize: 4, added });
    expect({ status, key: body.key }).toEqual({ status: 413, key: 'settings.added' });
    // So the app can sync the rest.
    expect((await save(revision, { tabSize: 4 })).status).toBe(200);
  });

  it('gives the whole name of a setting it refuses, so that the app can leave it out', async () => {
    const name = `file:///${'a'.repeat(LIMITS.keyLength)}`;
    const { status, body } = await save(0, { [name]: 1 });
    expect({ status, key: body.key }).toEqual({ status: 400, key: `settings.${name}` });
    expect(body.error).not.toContain('file:');
  });

  it('names a new setting, not a stored one, when there are too many', async () => {
    const stored = Object.fromEntries(Array.from({ length: LIMITS.keys }, (_, index) => [`key${index}`, 1]));
    const { revision } = (await save(0, stored)).body;
    const { status, body } = await save(revision, { key0: 2, added: 1 });
    expect({ status, key: body.key }).toEqual({ status: 413, key: 'settings.added' });
    // So the app can sync the rest.
    expect((await save(revision, { key0: 2 })).status).toBe(200);
  });

  it('refuses documents that are only small when compressed', async () => {
    expect((await save(0, { a: 'a'.repeat(LIMITS.bytes - 100) })).status).toBe(200);
    const { revision } = (await request('GET')).body;
    expect((await save(revision, { b: 'b'.repeat(1000) })).status).toBe(413);
    expect((await save(revision, { b: 'b'.repeat(LIMITS.bytes * 2) })).status).toBe(413);
    expect((await request('GET')).body.revision).toBe(revision);
  });

  it('accepts far more settings than anyone has', async () => {
    const settings = Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [`com.plugin.${i}`, { enabled: i % 2 === 0, port: 8000 + i, path: `/home/user/project-${i}` }]),
    );
    expect((await save(0, { ...defaults.settings, ...settings })).status).toBe(200);
    expect((await request('GET')).body.data.settings).toEqual({ ...defaults.settings, ...settings });
  });

  it('counts the settings that are already stored', () => {
    const full = { settings: Object.fromEntries(Array.from({ length: LIMITS.keys }, (_, i) => [`k${i}`, i])) };
    expect(() => applyChanges(full, { settings: { set: { one: 1 } } })).toThrow(/Only 1000/);
    expect(applyChanges(full, { settings: { set: { one: 1 }, remove: ['k0'] } }).settings.one).toBe(1);
  });

  it('limits how often an account can sync', async () => {
    const statuses = [];
    for (let i = 0; i < 121; i++) statuses.push((await request('GET')).status);
    expect(statuses.slice(0, 120).every((status) => status === 200)).toBe(true);
    expect(statuses[120]).toBe(429);
  });
});

/** Its own connection and modules, as in a cluster. */
function startWorker() {
  Object.assign(process.env, { ADMIN_EMAIL: 'admin@example.com', ADMIN_NAME: 'Admin', ADMIN_PASSWORD: 'password' });
  const { db, load } = loadWithDb(dbFile);
  load('entities/user.js');
  for (const name of ['login', 'appAuthCode', 'otp', 'paymentMethod', 'sponsor']) load(`entities/${name}.js`);
  return { db, load };
}

function upload(settings, baseRevision = 0) {
  return { baseRevision, changes: { settings: { set: settings } } };
}

function save(baseRevision, settings) {
  return request('PATCH', '', { body: upload(settings, baseRevision) });
}

async function request(method, route = '', { token = 'pro', user = token === 'free' ? FREE : PRO, body, raw = body && JSON.stringify(body) } = {}) {
  const target = new URL(`${url}${route}`);
  if (user !== null) target.searchParams.set('user', user);
  const response = await fetch(target, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { 'x-auth-token': token }) },
    body: raw,
  });
  const text = await response.text();
  return { status: response.status, body: text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
}

function count(table) {
  return worker.db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
}
