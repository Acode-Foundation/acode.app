import express from 'express';
import fileUpload from 'express-fileupload';

// Not imported, so that they share one copy of the module, like on the server.
const { createFailureLog, pruneFailures, readFailures, resume } = require('../../server/lib/failedRequests');
const log = require('../../server/lib/log')('test');
const redact = require('../../server/lib/redact');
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
  let traffic;
  let logged;

  beforeEach(async () => {
    logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    traffic = createTraffic({ getDb: () => db, sampleLoad: () => ({ cpu: 1, memory: 1 }), worker: 'one' });
    const app = express();
    app.use(traffic.middleware);
    app.use(fileUpload());
    app.use(express.json());
    app.use(resume);
    const api = express.Router();
    api.get('/plugin/:id', (_req, res) => res.status(404).send({ error: 'Plugin not found' }));
    api.get('/ok', (_req, res) => {
      log.error('Only a warning');
      res.send({ error: 'Not a failure' });
    });
    api.post('/order', async (req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      log.error('Order not created', { error: new TypeError(`No price for ${req.body.email}`) });
      res.status(500).json({ error: 'Failed to create order' });
    });
    api.post('/upload', (req, res) => {
      log.error('Upload failed', { error: new Error(`Bad zip: ${req.files.plugin.name}`) });
      res.status(500).send({ error: 'Failed to publish' });
    });
    api.get('/cleanup', (_req, res) => {
      for (const text of ['Real cause', 'Real cause', 'No rollback', 'No email', 'Too much']) log.error(text);
      res.status(500).send({ error: 'Failed to refund' });
    });
    api.get('/crash', () => {
      throw new Error('Out of paper');
    });
    api.get('/admin/failed-requests', (_req, res) => res.status(400).send({ error: 'Own' }));
    app.use('/api', api);
    app.use((_req, res) => res.sendStatus(403));
    app.use((error, _req, res, _next) => {
      log.error('Request failed', { error });
      res.status(500).send({ error: 'Internal server error' });
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('keep the first messages, so that the cause is not lost', async () => {
    await fetch(`http://127.0.0.1:${server.address().port}/api/cleanup`);
    await vi.waitFor(() => {
      traffic.tick();
      expect(traffic.failed('1h', 'server').failures[0].examples[0].detail).toBe('Real cause\nNo rollback\nNo email');
    });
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

it('merges failures older than two days per day, without losing any', () => {
  const day = (days, hours) => START - days * 86400000 + hours * 3600000;
  const log = createFailureLog();
  const times = [day(3, -12), day(3, 1), day(3, 2), day(1, 1), day(1, 2), day(40, 0)];
  for (const [index, time] of times.entries()) log.add({ ...failure, time, path: `/${index}` });
  log.save(db);
  for (let i = 0; i < 2; i += 1) pruneFailures(db, START / 1000, (START - 32 * 86400000) / 1000);
  expect(db.prepare('SELECT count FROM traffic_failure ORDER BY block').all()).toEqual([{ count: 3 }, { count: 1 }, { count: 1 }]);
  expect(JSON.parse(db.prepare('SELECT examples FROM traffic_failure ORDER BY block').get().examples)[0].path).toBe('/2');
  // Exactly three days later, the merged block still counts for the whole day.
  expect(read('7d', 'all', day(-4, 0))[0].count).toBe(5);
});

it('stays small when every failure is different', () => {
  const log = createFailureLog();
  for (let i = 0; i < 2000; i += 1) log.add({ ...failure, reason: `Reason ${i}` });
  log.save(db);
  log.add({ ...failure, status: 500, reason: 'Broken' });
  expect(db.prepare('SELECT COUNT(*) AS count, SUM(count) AS requests FROM traffic_failure').get()).toEqual({ count: 301, requests: 1000 });
  expect(readFailures(db, { range: '1h', time: START })).toMatchObject({ more: true, failures: { length: 100 } });
  expect(read()[0]).toMatchObject({ reason: 'Other reasons', count: 700 });
  // Full of refused requests, but a server error is still kept, in memory and in the database.
  log.save(db);
  expect(read('1h', 'server')).toMatchObject([{ reason: 'Broken', count: 1 }]);
});

it('handles long texts quickly', () => {
  const start = performance.now();
  for (const text of [
    'a'.repeat(16000),
    'https://'.repeat(2000),
    'http://'.repeat(2000),
    'http://?'.repeat(2000),
    'token'.repeat(3000),
    ':'.repeat(16000),
    '@.'.repeat(8000),
  ])
    redact(text, 200);
  expect(performance.now() - start).toBeLessThan(100);
});

it('removes what could identify someone or give access', () => {
  const clean = (text) => redact(text, 500);
  expect(clean('No user ann.lee+x@mail.example.com from 10.1.22.3')).toBe('No user [email] from [ip]');
  expect(clean('Blocked 2001:db8:85a3::8a2e:370:7334')).toBe('Blocked [ip]');
  expect(clean('GET https://api.example.com/v1/token?key=1&x=2 failed')).toBe('GET https://api.example.com/v1/token failed');
  expect(clean('Failed (HTTPS://api.example.com/a?key=1#x), "http://b.example.com/?q=2" Really? #1')).toBe(
    'Failed (HTTPS://api.example.com/a), "http://b.example.com/" Really? #1',
  );
  expect(clean('{"access_token":"abc","password": "p w"}')).not.toMatch(/abc|p w/);
  expect(clean('Authorization: Bearer abc.def')).toBe('Authorization: [hidden]');
  expect(clean('/reset/9f86d081884c7d659a2feaa0c55ad015')).toBe('/reset/[hidden]');
  expect(clean('SqliteError: no such column: price (server/apis/plugin.js:120)')).toBe(
    'SqliteError: no such column: price (server/apis/plugin.js:120)',
  );
  expect(clean('/plugin/com.example.my-long-plugin-name')).toBe('/plugin/com.example.my-long-plugin-name');
  expect(clean('Authorization: Basic dXNlcjpwYXNz')).toBe('Authorization: [hidden]');
  expect(clean('client_secret=abc userToken=abc apiKey: "k 1"')).toBe('client_secret=[hidden] userToken=[hidden] apiKey: [hidden]');
  expect(clean('ann%40example.com%ZZ')).not.toContain('ann');
  expect(clean("contact: '+919812345678'")).toBe("contact: '[phone]'");
  expect(clean('order_NXhj3kLm9PqRst pay_NXhj3kLm9PqRst rfnd_NXhj3kLm9PqRst GPA.3312-4455-6677-88990..0')).toBe(
    '[hidden] [hidden] [hidden] [hidden]',
  );
  expect(clean('order_acknowledged pay_attention plugin_123')).toBe('order_acknowledged pay_attention plugin_123');
  expect(clean('Set-Cookie: token=abc; sid=1234 5678')).toBe('Set-Cookie: [hidden]');
  expect(clean('sent Bearer abc.def.ghi, key rzp_live_abc123, ya29.a0AfH6, eyJhbGciOi.eyJzdWIi.abc')).toBe(
    'sent Bearer [hidden], key [hidden], [hidden], [hidden]',
  );
  expect(clean('token abcdef123, token expired, { token: [ "abc" ] }')).toBe('token [hidden], token expired, { token: [ [hidden] ] }');
  expect(clean('from ::1, fe80::1 and ::ffff:10.1.2.3 at 12:30:45')).toBe('from [ip], [ip] and [ip] at 12:30:45');
  expect(clean('ann%2540example.com 2000000123456789')).toBe('[email] [hidden]');
  // In JSON within JSON, in the text of an object, and encoded.
  expect(clean(String.raw`{"a":"{\"password\":\"hunter2\",\"otp\":\"123456\"}"}`)).not.toMatch(/hunter2|123456/);
  expect(clean(String.raw`Refund failed for\npay_N1abcDEF23GhIj from\n10.1.2.3`)).toBe('Refund failed for [hidden] from [ip]');
  expect(clean('/r?next=%2Forders%2Forder_N1abcDEF23GhIj%26token%3Dhunter2%2FGPA.3345-1111-2222-33333')).not.toMatch(/N1abc|hunter2|3345/);
  expect(clean(String.raw`{\"password\":\"it's \\\"mine\\\" now\",\"a\":1}`)).toBe(String.raw`{\"password\":[hidden],\"a\":1}`);
  for (const address of ['smtp://me:hunter2@localhost', 'smtp://me:hunt%2Fer%402@localhost', 'smtp%3A%2F%2Fme%3Ahunter2%40localhost'])
    expect(clean(address)).toBe('smtp://[hidden]@localhost');
  // Invisible characters can neither hide something nor fake another line.
  expect(clean('a\x1b[31mnn@exa\u200bmple.com\r\n2026-12-29 ERROR\u202e x')).toBe('[email] 2026-12-29 ERROR x');
  // The end of a long text could be half a secret.
  expect(redact(`${'word '.repeat(398)}secretvalue99 more`, 5000)).toMatch(/word …$/);
  expect(redact(`${'a'.repeat(195)} 9f86d081884c7d659a2feaa0c55ad015`, 200)).not.toContain('9f8');
});

it('redacts hostile texts quickly', () => {
  for (const part of ['%40', '%2540', '%252540', '@', '%25', '://', 'a.', '::', '\\"', "token='", '1.', '+1 ', '-']) {
    const text = part.repeat(2000 / part.length);
    redact(text, 500);
    const start = performance.now();
    for (let i = 0; i < 5; i += 1) redact(text, 500);
    // Far more than it takes, because the computer may be busy. Without limits it would be 65 ms each.
    expect([part, (performance.now() - start) / 5 < 25]).toEqual([part, true]);
  }
});
