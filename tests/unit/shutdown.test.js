import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createShutdown, HAND_OVER_MS, WAIT_MS } from '../../server/lib/shutdown';

const serverCopy = require('./fixtures/serverCopy.cjs');
const TIMEOUT = 60_000;

describe('createShutdown', () => {
  let server;
  let port;
  let agent;
  let shutdown;
  let signals;
  let exit;
  let exited;
  /** Requests that the server holds until the test answers them. */
  let held;

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    held = [];
    signals = {};
    exited = new Promise((resolve) => {
      exit = vi.fn(resolve);
    });
    agent = new http.Agent({ keepAlive: true });
    server = http.createServer((req, res) =>
      shutdown.middleware(req, res, () => {
        if (req.url === '/slow') held.push(res);
        else res.end('done');
      }),
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    ({ port } = server.address());
  });

  afterEach(async () => {
    for (const res of held) res.destroy();
    agent.destroy();
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    vi.restoreAllMocks();
  });

  function start(options) {
    shutdown = createShutdown({ exit, signals: { on: (signal, listener) => Object.assign(signals, { [signal]: listener }) }, ...options });
  }

  function get(url, options = {}) {
    return new Promise((resolve, reject) => {
      http
        .get({ port, host: '127.0.0.1', path: url, agent, ...options }, (res) => {
          let body = '';
          res.on('data', (data) => {
            body += data;
          });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        })
        .on('error', reject);
    });
  }

  it('answers the requests that are open, takes no new ones, and exits', async () => {
    start();
    shutdown.watch(server);
    // A connection that is kept open, as a proxy has it.
    expect((await get('/')).body).toBe('done');
    const slow = get('/slow');
    await vi.waitFor(() => expect(held).toHaveLength(1));

    signals.SIGINT();
    expect(shutdown.isStopping()).toBe(true);
    await vi.waitFor(() => expect(server.listening).toBe(false));
    await expect(get('/', { agent: false })).rejects.toThrow('ECONNREFUSED');
    expect(exit).not.toHaveBeenCalled();

    held.pop().end('late');
    expect(await slow).toMatchObject({ status: 200, body: 'late' });
    expect(await exited).toBe(0);
  });

  it('tells a client with an open connection not to use it again', async () => {
    start();
    shutdown.watch(server);
    const socket = net.connect(port, '127.0.0.1');
    await once(socket, 'connect');
    let answer = '';
    socket.on('data', (data) => {
      answer += data;
    });
    // Its first request is still open when the worker stops, so the connection stays, and the second one arrives on it.
    socket.write('GET /slow HTTP/1.1\r\nHost: a\r\n\r\n');
    await vi.waitFor(() => expect(held).toHaveLength(1));
    signals.SIGTERM();
    socket.write('GET / HTTP/1.1\r\nHost: a\r\n\r\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    held.pop().end('first');

    expect(await exited).toBe(0);
    await vi.waitFor(() => expect(answer).toContain('done'));
    const [, second] = answer.split('first');
    expect(second).toMatch(/Connection: close/i);
  });

  it('stays a moment as a cluster worker, for connections that are on their way to it', async () => {
    start({ handOverMs: 200 });
    shutdown.watch(server);
    const before = Date.now();
    signals.SIGINT();
    await vi.waitFor(() => expect(server.listening).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Nothing is open, but the primary process may have sent a connection that this worker has yet to send back.
    expect(exit).not.toHaveBeenCalled();
    expect(await exited).toBe(0);
    expect(Date.now() - before).toBeGreaterThanOrEqual(190);
  });

  it('waits for what else must end', async () => {
    start();
    let finish;
    const job = new Promise((resolve) => {
      finish = resolve;
    });
    const closer = vi.fn(() => job);
    shutdown.watch(server, [closer]);
    signals.SIGINT();
    await vi.waitFor(() => expect(server.listening).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closer).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    finish();
    expect(await exited).toBe(0);
  });

  it('exits after the wait with requests open, and says how many', async () => {
    start({ waitMs: 100 });
    shutdown.watch(server);
    const slow = get('/slow').catch((error) => error);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    signals.SIGINT();
    expect(await exited).toBe(0);
    expect(console.warn.mock.calls.flat().join('\n')).toMatch(/WARN\s+server\s+Worker stopped before everything ended\s+requests=1 waited=100/);
    held.pop().destroy();
    await slow;
  });

  it('exits at once on a second signal, and with an error when something can’t be closed', async () => {
    start();
    shutdown.watch(server);
    get('/slow').catch(() => {});
    await vi.waitFor(() => expect(held).toHaveLength(1));
    signals.SIGINT();
    signals.SIGINT();
    expect(exit).toHaveBeenLastCalledWith(1);

    exit.mockClear();
    start();
    const other = http.createServer();
    await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
    shutdown.watch(other, [() => Promise.reject(new Error('Stuck'))]);
    signals.SIGTERM();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
  });
});

it('has pm2 wait for a worker longer than it needs, and leave the programs that it started alone', () => {
  const [app] = require('../../ecosystem.config.cjs').apps;
  expect(app.kill_timeout).toBeGreaterThan(WAIT_MS + HAND_OVER_MS);
  expect(app.wait_ready).toBe(true);
  // Or the scan of an upload ends with the signal, while the worker still waits for it.
  expect(app.treekill).toBe(false);
});

describe('a real worker', () => {
  let copy;
  let child;

  beforeEach(() => {
    copy = serverCopy();
    // The server signs in to Google at its start, which needs a key but no network.
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    fs.writeFileSync(
      path.join(copy.root, 'data/key.json'),
      JSON.stringify({ type: 'service_account', client_email: 'a@b.c', private_key: privateKey }),
    );
  });

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    child = null;
    copy.remove();
  });

  const env = (more) => ({
    PATH: process.env.PATH,
    NODE_ENV: 'production',
    ADMIN_EMAIL: 'a@example.com',
    ADMIN_NAME: 'Admin',
    ADMIN_PASSWORD: 'x',
    ...more,
  });

  async function freePort() {
    const server = net.createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  it(
    'tells its parent when it is ready, ends an open request after the signal and exits cleanly',
    async () => {
      const port = await freePort();
      // With a channel to the parent, as pm2 starts it.
      child = spawn(process.execPath, ['server/main.js'], { cwd: copy.root, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: env({ PORT: port }) });
      const [message] = await once(child, 'message');
      expect(message).toBe('ready');
      expect((await fetch(`http://127.0.0.1:${port}/api/status`)).status).toBe(200);

      // A request whose body is still on its way.
      const body = JSON.stringify({ email: '' });
      const socket = net.connect(port, '127.0.0.1');
      await once(socket, 'connect');
      let answer = '';
      socket.on('data', (data) => {
        answer += data;
      });
      socket.write(
        `POST /api/login HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nX-Requested-With: test\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 5)}`,
      );
      await new Promise((resolve) => setTimeout(resolve, 300));

      child.kill('SIGINT');
      await vi.waitFor(
        async () => expect(await fetch(`http://127.0.0.1:${port}/api/status`).catch((error) => error.cause?.code)).toBe('ECONNREFUSED'),
        {
          timeout: 10_000,
        },
      );
      expect(child.exitCode).toBeNull();

      socket.write(body.slice(5));
      const [code] = await once(child, 'exit');
      expect(code).toBe(0);
      expect(answer).toMatch(/^HTTP\/1\.1 400 /);
      expect(answer).toContain('Email and password are required.');
    },
    TIMEOUT,
  );

  it(
    'checks a start without serving or running jobs, and fails when a worker could not start',
    () => {
      const check = () =>
        spawnSync(process.execPath, ['server/main.js', '--check'], { cwd: copy.root, encoding: 'utf8', env: env({ PORT: 1 }), timeout: TIMEOUT });
      const passed = check();
      expect(passed.stdout).toMatch(/INFO\s+server\s+Start checked/);
      expect(passed.stdout).not.toContain('Worker started');
      expect(passed.status).toBe(0);

      // A file that a worker loads at its start.
      fs.appendFileSync(path.join(copy.root, 'server/crons/index.js'), '\nrequire("./missing");\n');
      const failed = check();
      expect(failed.status).not.toBe(0);
      expect(failed.stdout + failed.stderr).toContain("Cannot find module './missing'");
    },
    TIMEOUT,
  );
});
