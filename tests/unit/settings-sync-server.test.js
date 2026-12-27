import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import Database from 'better-sqlite3';

const serverCopy = require('./fixtures/serverCopy.cjs');
const TIMEOUT = 60_000;

let copy;
let child;
let db;
let origin;

// The real server with all of its middleware, on a copy with an empty database and no credentials.
beforeAll(async () => {
  copy = serverCopy();
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  fs.writeFileSync(
    path.join(copy.root, 'data/key.json'),
    JSON.stringify({ type: 'service_account', client_email: 'a@b.c', private_key: privateKey }),
  );
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server/main.js'], {
    cwd: copy.root,
    stdio: 'ignore',
    env: { PATH: process.env.PATH, PORT: port, NODE_ENV: 'production', ADMIN_EMAIL: 'a@example.com', ADMIN_NAME: 'Admin', ADMIN_PASSWORD: 'x' },
  });
  await vi.waitFor(async () => expect((await fetch(`${origin}/api/status`)).status).toBe(200), { timeout: TIMEOUT - 5000, interval: 100 });
  db = new Database(path.join(copy.root, 'data/db.sqlite3'));
  db.exec(`INSERT INTO user (id, name, email, password, acode_pro) VALUES (50, 'Pro', 'pro@example.com', '', 1);
    INSERT INTO login (user_id, token, type, expired_at) VALUES (50, 'pro', 'app', '2999-01-01')`);
}, TIMEOUT);

afterAll(async () => {
  db?.close();
  if (child?.exitCode === null) {
    const stopped = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await stopped;
  }
  copy?.remove();
});

const json = { 'content-type': 'application/json' };
const large = JSON.stringify({ baseRevision: 0, changes: { settings: { set: { a: 'a'.repeat(2_000_000) } } } });

it.each(['/api/settings-sync', '/API/Settings-Sync', '/api/settings-sync/'])(
  'checks the account and its own limit before reading a body at %s',
  async (route) => {
    // Broken on purpose: a parser that comes first would answer to that instead.
    expect((await send(route, { headers: json, body: '{' })).status).toBe(401);
    expect((await send(route, { headers: { ...json, 'x-auth-token': 'pro' }, body: large })).status).toBe(413);
  },
);

it('refuses requests that another site can make a browser send', async () => {
  const cookie = 'token=pro';
  for (const headers of [{ cookie }, { cookie, origin: 'https://example.com', 'content-type': 'text/plain' }]) {
    expect((await send('/api/settings-sync', { method: 'DELETE', headers })).status).toBe(403);
  }
  // JSON needs a preflight, which only allows known origins.
  const preflight = await send('/api/settings-sync', { method: 'OPTIONS', headers: { origin: 'https://example.com' } });
  expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
});

it.each(['true', '{"a":1}', '["pro"]', '[["pro"]]'])('takes a cookie with the JSON value %s as signed out', async (value) => {
  const headers = { cookie: `token=${encodeURIComponent(`j:${value}`)}` };
  expect((await send('/api/settings-sync', { method: 'GET', headers })).status).toBe(401);
});

it('syncs, and leaves the bodies of other routes to their parser', async () => {
  const body = JSON.stringify({ baseRevision: 0, changes: { settings: { set: { tabSize: 4 } } } });
  const { revision } = await (await send('/api/settings-sync', { headers: { ...json, 'x-auth-token': 'pro' }, body })).json();
  expect(revision).toBeGreaterThan(0);
  const login = await send('/api/login', { method: 'POST', headers: json, body: '{"email":"x","password":"y"}' });
  expect(await login.json()).toEqual({ error: 'Email or Password is incorrect.' });
});

function send(route, { method = 'PATCH', ...options }) {
  return fetch(`${origin}${route}?user=50`, { method, ...options });
}

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}
