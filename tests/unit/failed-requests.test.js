import express from 'express';
import fileUpload from 'express-fileupload';

// Not imported, so that they share one copy of the module, like on the server.
const { createFailureLog, readFailures, redact, resume, watchConsole } = require('../../server/lib/failedRequests');
const { createTraffic } = require('../../server/lib/traffic');
const { openTrafficDb } = require('../../server/lib/trafficDb');

const START = Date.UTC(2026, 11, 26, 12, 0, 0);
let db;
beforeEach(() => {
  db = openTrafficDb(':memory:');
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});
const failure = { time: START, status: 404, route: 'GET /api/plugin/:id', reason: 'Plugin not found', path: '/api/plugin/x' };
const read = (range = '1h', kind = 'all', time = START) => readFailures(db, { range, kind, time }).failures;

describe('requests of a server', () => {
  let server;
  let restore;
  let traffic;
  let logged;

  beforeEach(async () => {
    logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    restore = watchConsole();
    traffic = createTraffic({ getDb: () => db, sampleLoad: () => ({ cpu: 1, memory: 1 }), worker: 'one' });
    const app = express();
    app.use(traffic.middleware);
    app.use(fileUpload());
    app.use(express.json());
    app.use(resume);
    const api = express.Router();
    api.get('/plugin/:id', (_req, res) => res.status(404).send({ error: 'Plugin not found' }));
    api.get('/ok', (_req, res) => {
      console.error('Only a warning');
      res.send({ error: 'Not a failure' });
    });
    api.post('/order', async (req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      console.error('Failed to create the order:', new TypeError(`No price for ${req.body.email}`));
      res.status(500).json({ error: 'Failed to create order' });
    });
    api.post('/upload', (req, res) => {
      console.error(new Error(`Bad zip: ${req.files.plugin.name}`));
      res.status(500).send({ error: 'Failed to publish' });
    });
    api.get('/crash', () => {
      throw new Error('Out of paper');
    });
    api.get('/admin/failed-requests', (_req, res) => res.status(400).send({ error: 'Own' }));
    app.use('/api', api);
    app.use((_req, res) => res.sendStatus(403));
    app.use((error, _req, res, _next) => {
      console.error('Unhandled error:', error);
      res.status(500).send({ error: 'Internal server error' });
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
  });
  afterEach(async () => {
    restore();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('are listed with their reason, and server errors with what was logged', async () => {
    const send = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
    const headers = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 16; wv) Chrome', 'Content-Type': 'application/json' };
    const form = new FormData();
    form.append('plugin', new Blob([new Uint8Array(300000)]), 'plugin.zip');
    // At the same time, so that what one logs must not end up at another.
    const answers = await Promise.all([
      send('/api/plugin/one?token=abc', { headers }),
      send('/api/plugin/two', { headers }),
      send('/api/ok'),
      send('/api/order', { method: 'POST', headers, body: JSON.stringify({ email: 'ann@example.com' }) }),
      send('/api/crash'),
      send('/nothing'),
      send('/api/upload', { method: 'POST', body: form }),
      send('/api/admin/failed-requests'),
    ]);
    // The answers themselves stay the same.
    expect(await answers[3].json()).toEqual({ error: 'Failed to create order' });
    await vi.waitFor(() => {
      traffic.tick();
      expect(traffic.failed('1h', 'all').failures).toHaveLength(5);
      expect(traffic.failed('1h', 'refused').failures[0].count).toBe(2);
    });
    const { failures, more } = traffic.failed('1h', 'server');
    expect(more).toBe(false);
    const order = failures.find(({ route }) => route === 'POST /api/order');
    expect(order).toMatchObject({ status: 500, reason: 'Failed to create order', count: 1 });
    expect(order.examples).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: '/api/order',
        client: 'Android app',
        detail: expect.stringMatching(/^TypeError: No price for \[email\] \(tests\/unit\/failed-requests\.test\.js:\d+\)$/),
      }),
    ]);
    expect(failures.find(({ route }) => route.endsWith('/crash')).examples[0].detail).toMatch(/^Error: Out of paper/);
    // Reading a file must not lose what belongs to the request.
    expect(failures.find(({ route }) => route.endsWith('/upload')).examples[0].detail).toMatch(/^Error: Bad zip: plugin.zip/);
    const refused = traffic.failed('1h', 'refused').failures;
    expect(refused.map(({ status, reason }) => [status, reason])).toEqual([
      [404, 'Plugin not found'],
      [403, 'Forbidden'],
    ]);
    expect(refused[0].examples.map(({ path }) => path).sort()).toEqual(['/api/plugin/one', '/api/plugin/two']);
    expect(refused[0].examples[0]).not.toHaveProperty('detail');
    // Everything is still logged as before.
    expect(logged).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(db.prepare('SELECT * FROM traffic_failure').all())).not.toMatch(/abc|ann@|127\.0/);
  });
});

it('adds up workers and blocks and keeps the latest examples', () => {
  for (const [worker, minutes] of [0, 1, 25].entries()) {
    const log = createFailureLog();
    for (let i = 0; i < 4; i += 1) log.add({ ...failure, time: START + minutes * 60000 + i, path: `/${worker}/${i}` });
    log.save(db);
  }
  const later = START + 26 * 60000;
  expect(db.prepare('SELECT COUNT(*) AS count FROM traffic_failure').get().count).toBe(2);
  expect(read('1h', 'all', later)).toMatchObject([{ count: 12, lastAt: START + 25 * 60000 + 3 }]);
  expect(read('1h', 'all', later)[0].examples.map(({ path }) => path)).toEqual(['/2/3', '/2/2', '/2/1', '/2/0']);
  expect(JSON.parse(db.prepare('SELECT examples FROM traffic_failure ORDER BY block').get().examples).map(({ path }) => path)).toEqual([
    '/1/3',
    '/1/2',
    '/1/1',
    '/1/0',
    '/0/3',
  ]);
});

it('lists server errors first and refuses unknown filters', () => {
  const log = createFailureLog();
  for (let i = 0; i < 3; i += 1) log.add(failure);
  log.add({ ...failure, status: 500, reason: 'Broken' });
  log.add({ ...failure, time: START - 2 * 86400000, reason: 'Old' });
  log.save(db);
  expect(read().map(({ status }) => status)).toEqual([500, 404]);
  expect(read('7d', 'refused').map(({ reason }) => reason)).toEqual(['Plugin not found', 'Old']);
  expect(readFailures(db, { range: 'toString', time: START })).toBeNull();
  expect(readFailures(db, { range: '1h', kind: 'constructor', time: START })).toBeNull();
});

it('stays small when every failure is different', () => {
  const log = createFailureLog();
  for (let i = 0; i < 2000; i += 1) log.add({ ...failure, reason: `Reason ${i}` });
  log.save(db);
  expect(db.prepare('SELECT COUNT(*) AS count, SUM(count) AS requests FROM traffic_failure').get()).toEqual({ count: 301, requests: 1000 });
  expect(readFailures(db, { range: '1h', time: START })).toMatchObject({ more: true, failures: { length: 100 } });
  expect(read()[0]).toMatchObject({ reason: 'Other reasons', count: 700 });
});

it('removes what could identify someone or give access', () => {
  const clean = (text) => redact(text, 500);
  expect(clean('No user ann.lee+x@mail.example.com from 10.1.22.3')).toBe('No user [email] from [ip]');
  expect(clean('Blocked 2001:db8:85a3::8a2e:370:7334')).toBe('Blocked [ip]');
  expect(clean('GET https://api.example.com/v1/token?key=1&x=2 failed')).toBe('GET https://api.example.com/v1/token failed');
  expect(clean('{"access_token":"abc","password": "p w"}')).not.toMatch(/abc|p w/);
  expect(clean('Authorization: Bearer abc.def')).toBe('Authorization: [hidden]');
  expect(clean('/reset/9f86d081884c7d659a2feaa0c55ad015')).toBe('/reset/[hidden]');
  expect(clean('SqliteError: no such column: price (server/apis/plugin.js:120)')).toBe(
    'SqliteError: no such column: price (server/apis/plugin.js:120)',
  );
  expect(clean('/plugin/com.example.my-long-plugin-name')).toBe('/plugin/com.example.my-long-plugin-name');
  expect(redact(`${'a'.repeat(195)} 9f86d081884c7d659a2feaa0c55ad015`, 200)).not.toContain('9f8');
});
