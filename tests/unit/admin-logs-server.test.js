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
let origin;

// The real server on a copy with an empty database and no credentials.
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
  const port = await new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = server.address();
      server.close(() => resolve(free));
    });
  });
  origin = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server/main.js'], {
    cwd: copy.root,
    stdio: 'ignore',
    env: { PATH: process.env.PATH, PORT: port, NODE_ENV: 'production', ADMIN_EMAIL: 'a@example.com', ADMIN_NAME: 'Admin', ADMIN_PASSWORD: 'x' },
  });
  await vi.waitFor(async () => expect((await fetch(`${origin}/api/status`)).status).toBe(200), { timeout: TIMEOUT - 5000, interval: 100 });
  const db = new Database(path.join(copy.root, 'data/db.sqlite3'));
  db.exec(`INSERT INTO user (id, name, email, password, role) VALUES (50, 'Boss', 'boss@example.com', '', 'admin'), (51, 'User', 'user@example.com', '', 'user');
    INSERT INTO login (user_id, token, type, expired_at) VALUES
      (50, 'boss', 'web', '2999-01-01'), (50, 'boss-app', 'app', '2999-01-01'), (51, 'user', 'web', '2999-01-01')`);
  db.close();
}, TIMEOUT);

afterAll(async () => {
  await stop();
  copy?.remove();
});

it('shows the log to web admins only, checks the filters and keeps its own requests out of the traffic', async () => {
  const { body } = await vi.waitFor(async () => {
    const answer = await read('level=info&area=server&text=worker%20START');
    expect(answer.body.lines).toHaveLength(1);
    return answer;
  });
  expect(body).toMatchObject({ more: false, lines: [{ level: 'info', area: 'server', message: 'Worker started', count: 1 }] });
  expect(body.lines[0].details).toContain(`pid=${child.pid}`);
  expect(body.areas).toContain('payment');
  expect(body.newest).toBeGreaterThanOrEqual(body.lines[0].id);
  expect((await read(`after=${body.newest}`)).body.lines).toEqual([]);
  for (const token of ['', 'user', 'boss-app']) expect((await read('', token)).status).toBe(401);
  for (const query of ['level=fatal', 'level=info&level=warn', 'before=x', 'from=-1', 'to=1.5', 'text=a&text=b', `text=${'a'.repeat(101)}`])
    expect([query, (await read(query)).status]).toEqual([query, 400]);
  // Refused requests of other routes are listed there.
  await fetch(`${origin}/api/admin/users`);
  await vi.waitFor(
    async () => {
      const { failures } = await (await fetch(`${origin}/api/admin/failed-requests?range=1h&kind=all`, { headers: { cookie: 'token=boss' } })).json();
      expect(failures).toHaveLength(1);
      expect(failures[0].route).not.toContain('logs');
    },
    { timeout: 10000 },
  );
}, 20000);

it('has logged a clean stop', async () => {
  const { pid } = child;
  await stop();
  const db = new Database(path.join(copy.root, 'data/logs.sqlite3'), { readonly: true });
  expect(db.prepare("SELECT details FROM log WHERE message = 'Worker stopped'").pluck().all()).toEqual([expect.stringContaining(`pid=${pid}`)]);
  db.close();
});

async function read(query, token = 'boss') {
  const res = await fetch(`${origin}/api/admin/logs?${query}`, { headers: { cookie: `token=${token}` } });
  return { status: res.status, body: await res.json() };
}

async function stop() {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const stopped = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await stopped;
}
