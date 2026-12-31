import http from 'node:http';
import express from 'express';
import { createTraffic, percentile, routeLabel } from '../../server/lib/traffic';
import { openTrafficDb } from '../../server/lib/trafficDb';
import { groupLocations, locate } from '../../server/lib/trafficLocations';

const START = Date.UTC(2026, 11, 25, 12, 0, 0);
let db;
let time;
let traffic;
const entry = { route: 'GET /api/plugins', isApi: true, status: 200, bytesIn: 100, bytesOut: 1000, duration: 20 };

const create = (worker = 'one', load = {}) =>
  createTraffic({ now: () => time, getDb: () => db, sampleLoad: () => ({ cpu: 40, memory: 60, ...load }), worker });
/** Moves the clock and runs the 5-second ticks in between. */
function advance(seconds, workers = [traffic]) {
  for (let i = 0; i < seconds; i += 5) {
    time += 5000;
    for (const worker of workers) worker.tick();
  }
}
/** Reads once all workers had time to save. */
function report(range, reader = traffic) {
  time += 1000;
  const result = reader.report(range);
  time -= 1000;
  return result;
}

beforeEach(() => {
  db = openTrafficDb(':memory:');
  time = START;
  traffic = create();
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

it('reports live requests, bandwidth, errors and load in 5-second steps', () => {
  traffic.record(entry);
  traffic.record({ ...entry, status: 404 });
  traffic.record({ ...entry, isApi: false, route: 'Website pages', status: 500 });
  advance(5);
  const { points, totals, routes } = report('live');
  expect(points).toHaveLength(60);
  expect(points.at(-1)).toMatchObject({
    seconds: 5,
    api: 2,
    web: 1,
    clientErrors: 1,
    serverErrors: 1,
    bytesIn: 300,
    bytesOut: 3000,
    cpu: 40,
    memory: 60,
  });
  // Before the server started there is nothing to report, which is not zero.
  expect(points.at(-2)).toEqual({ t: START - 5000, seconds: 0 });
  expect(totals).toMatchObject({ seconds: 5, api: 2, web: 1, bytesOut: 3000 });
  expect(routes).toEqual([
    { route: 'GET /api/plugins', requests: 2, errors: 1, bytesOut: 2000, duration: 40 },
    { route: 'Website pages', requests: 1, errors: 1, bytesOut: 1000, duration: 20 },
  ]);
  advance(600);
  expect(report('live').totals).toMatchObject({ seconds: 300, api: 0, p95: null });
});

it('saves a minute every few seconds, keeps idle ones and adds to a minute after a restart', () => {
  traffic.record(entry);
  advance(30);
  expect(db.prepare('SELECT minute, api FROM traffic_minute').all()).toEqual([{ minute: START / 1000, api: 1 }]);
  // Reports leave out the minute that is not over yet.
  expect(report('1h').totals.api).toBe(0);
  advance(90);
  expect(db.prepare('SELECT minute, api FROM traffic_minute').all()).toEqual([
    { minute: START / 1000, api: 1 },
    { minute: START / 1000 + 60, api: 0 },
  ]);
  time = START + 30000;
  traffic = create();
  traffic.record({ ...entry, duration: 9000 });
  advance(30);
  const row = db.prepare('SELECT * FROM traffic_minute WHERE minute=?').get(START / 1000);
  expect(row).toMatchObject({ api: 2, bytes_out: 2000, cpu: 40 });
  expect(JSON.parse(row.latency).reduce((sum, count) => sum + count, 0)).toBe(2);
  expect(db.prepare('SELECT * FROM traffic_route').all()).toEqual([
    { block: START / 1000, route: 'GET /api/plugins', requests: 2, errors: 0, bytes_out: 2000, duration: 9020 },
  ]);
});

it('bases history rates on the minutes that were recorded', () => {
  for (let minute = 0; minute < 3; minute += 1) {
    traffic.record(entry);
    advance(60);
  }
  const hour = report('1h');
  expect(hour.points).toHaveLength(60);
  expect(hour.totals).toMatchObject({ seconds: 180, api: 3 });
  const day = report('24h');
  expect(day.points).toHaveLength(96);
  expect(day.points.at(-1)).toMatchObject({ t: START, seconds: 180, api: 3 });
  expect(day.routes).toEqual([{ route: 'GET /api/plugins', requests: 3, errors: 0, bytesOut: 3000, duration: 60 }]);
  expect(report('7d').points).toHaveLength(84);
  expect(report('constructor')).toBeNull();
});

it('retries minutes that could not be saved and deletes old rows', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  db.prepare("INSERT INTO traffic_minute(minute,latency) VALUES(?,'[]')").run(START / 1000 - 33 * 86400);
  traffic.record(entry);
  const working = db;
  db = {
    transaction() {
      throw new Error('database is locked');
    },
  };
  advance(60);
  expect(log).toHaveBeenCalled();
  db = working;
  advance(5);
  expect(db.prepare('SELECT minute, api FROM traffic_minute').all()).toEqual([
    { minute: START / 1000, api: 1 },
    { minute: START / 1000 + 60, api: 0 },
  ]);
});

it('keeps the requests of a minute in which the server restarts, and counts none twice', () => {
  const other = create('two');
  for (let i = 0; i < 4; i += 1) {
    traffic.record(entry);
    other.record(entry);
    advance(5, [traffic, other]);
  }
  // Both stop here without any notice.
  time = START + 25000;
  traffic = create('three');
  traffic.record(entry);
  advance(60);
  expect(report('1h').totals.api).toBe(9);
  expect(report('1h').routes).toMatchObject([{ requests: 9, bytesOut: 9000 }]);
});

it('averages the load over the whole minute, although it is saved in parts', () => {
  let cpu = 0;
  traffic = createTraffic({ now: () => time, getDb: () => db, sampleLoad: () => ({ cpu, memory: 60 }), worker: 'one' });
  advance(30);
  cpu = 100;
  advance(30);
  expect(db.prepare('SELECT cpu, memory FROM traffic_minute').get()).toEqual({ cpu: 50, memory: 60 });
});

it('estimates percentiles from the histogram', () => {
  expect(percentile(new Array(12).fill(0), 0.95)).toBeNull();
  const counts = new Array(12).fill(0);
  counts[2] = 100; // 10 to 25 ms
  expect(percentile(counts, 0.5)).toBe(17.5);
  counts[11] = 100;
  expect(percentile(counts, 0.95)).toBe(10000);
});

it('names requests by route pattern and measures bytes on a reused connection', async () => {
  const app = express();
  app.use(traffic.middleware);
  const api = express.Router();
  api.get('/plugin/:id', (_req, res) => res.send('x'.repeat(5000)));
  api.get('/admin/live', (_req, res) => res.json({}));
  app.use('/api', api);
  app.use('/api/*path', (_req, res) => res.status(404).send({ error: 'Not found' }));
  app.get('*path', (_req, res) => res.send('page'));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const get = (path, method = 'GET') =>
    new Promise((resolve, reject) => {
      http
        .request({ port: server.address().port, path, method, agent }, (res) => res.resume().on('end', resolve))
        .on('error', reject)
        .end();
    });
  await get('/api/plugin/secret-id?email=a@example.com');
  await get('/api/admin/live?topic=traffic');
  await get('/API/plugin/other');
  await get('/api/nothing/private-path');
  await get('/about');
  agent.destroy();
  await new Promise((resolve) => server.close(resolve));
  time = START + 5000;
  traffic.tick();
  const { routes, totals } = report('live');
  const names = routes.map(({ route }) => route);
  expect(names).toEqual(expect.arrayContaining(['GET /api/plugin/:id', 'API: refused or not found', 'Website pages']));
  expect(names).toHaveLength(3);
  expect(JSON.stringify(routes)).not.toMatch(/secret|example\.com|private/);
  expect(totals).toMatchObject({ api: 3, web: 1, clientErrors: 1 });
  const plugin = routes.find(({ route }) => route === 'GET /api/plugin/:id');
  expect(plugin.requests).toBe(2);
  // Bodies plus headers of these two responses only, not everything sent on the connection so far.
  expect(plugin.bytesOut).toBeGreaterThan(10000);
  expect(plugin.bytesOut).toBeLessThan(12000);
});

it('names requests of settings sync also when they are refused or fail', async () => {
  const app = express();
  const names = [];
  app.use((req, res, next) => {
    res.once('close', () => names.push(routeLabel(req)));
    next();
  });
  const sync = express.Router();
  sync.use((req, res, next) => (req.query.user ? next() : res.status(401).send({ error: 'Not logged in.' })));
  for (const path of ['/', '/history/:revision']) {
    sync.get(path, () => {
      throw new Error('Broken');
    });
  }
  app.use('/api/settings-sync', sync);
  app.use((_error, _req, res, _next) => res.status(500).send({ error: 'Broken' }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  for (const path of ['/api/settings-sync', '/api/settings-sync?user=1', '/API/Settings-Sync/history/5?user=1']) {
    await (await fetch(`http://127.0.0.1:${server.address().port}${path}`)).text();
  }
  await vi.waitFor(() => expect(names).toHaveLength(3));
  await new Promise((resolve) => server.close(resolve));
  // Express resets the `baseUrl` when an error leaves the router.
  expect(names).toEqual(['GET /api/settings-sync (refused)', 'GET /api/settings-sync', 'GET /api/settings-sync/history/:revision']);
});

it('names routes of the API whose handler failed like the ones that worked', async () => {
  const app = express();
  const names = [];
  app.use((req, res, next) => {
    res.once('close', () => names.push(routeLabel(req)));
    next();
  });
  const fail = () => {
    throw new Error('Broken');
  };
  const router = express.Router();
  router.get('/plugins', fail);
  const plugin = express.Router();
  plugin.get('/', fail);
  plugin.get('/:id/history', fail);
  router.use('/plugin', plugin);
  app.use('/api', router);
  app.get('/broken', fail);
  app.use((_error, _req, res, _next) => res.status(500).send({ error: 'Broken' }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  for (const path of ['/api/plugins?x=/api/plugins', '/api/plugin/', '/api/Plugin/secret-id/history', '/broken']) {
    await (await fetch(`http://127.0.0.1:${server.address().port}${path}`)).text();
  }
  await vi.waitFor(() => expect(names).toHaveLength(4));
  await new Promise((resolve) => server.close(resolve));
  expect(names).toEqual(['GET /api/plugins', 'GET /api/plugin', 'GET /api/plugin/:id/history', 'GET /broken']);
});

it('adds up the workers of a cluster, whichever one answers', () => {
  const workers = [traffic, create('two', { cpu: 60, processMemory: 100, loopDelay: 30 })];
  workers[0].record({ ...entry, location: { country: 'IN', region: 'MH' } });
  workers[1].record({ ...entry, location: { country: 'IN', region: 'DL' }, status: 500 });
  workers[1].record({ ...entry, location: { country: 'DE', region: '' } });
  advance(5, workers);
  // Only one worker has saved the next step so far, so it isn't shown yet.
  time += 5000;
  workers[0].tick();
  expect(traffic.report('live').points.at(-1)).toMatchObject({ t: START, api: 3, cpu: 50 });
  workers[1].tick();
  for (const reader of workers) {
    const live = report('live', reader);
    expect(live.points.at(-1)).toMatchObject({ t: START + 5000, api: 0, seconds: 5 });
    expect(live.totals).toMatchObject({ api: 3, serverErrors: 1, seconds: 10 });
    expect(live.routes).toEqual([{ route: 'GET /api/plugins', requests: 3, errors: 1, bytesOut: 3000, duration: 60 }]);
    expect(live.server).toMatchObject({ workers: 2, openRequests: 0, processMemory: 100, loopDelay: 30 });
    expect(live.countries).toEqual([
      {
        country: 'IN',
        requests: 2,
        errors: 1,
        bytesOut: 2000,
        regions: [
          { name: 'Maharashtra', requests: 1, errors: 0, bytesOut: 1000 },
          { name: 'Delhi', requests: 1, errors: 1, bytesOut: 1000 },
        ],
      },
      { country: 'DE', requests: 1, errors: 0, bytesOut: 1000, regions: [{ name: 'Unknown region', requests: 1, errors: 0, bytesOut: 1000 }] },
    ]);
  }
  advance(50, workers);
  const hour = report('1h');
  expect(hour.totals).toMatchObject({ api: 3, seconds: 60 });
  expect(hour.countries.map(({ country, requests }) => [country, requests])).toEqual([
    ['IN', 2],
    ['DE', 1],
  ]);
  // A stopped worker no longer counts as running, but its requests stay.
  advance(20, [traffic]);
  expect(report('live').server.workers).toBe(1);
  expect(report('live').totals.api).toBe(3);
});

it('finds countries locally and names regions, including renamed codes', () => {
  expect(locate('49.36.0.1').country).toBe('IN');
  for (const ip of ['127.0.0.1', '::1', '10.0.0.1', 'bad', undefined]) expect(locate(ip)).toEqual({ country: '', region: '' });
  const count = { requests: 1, errors: 0, bytesOut: 0 };
  const [poland] = groupLocations([
    { country: 'PL', region: 'MZ', ...count, requests: 3 },
    { country: 'PL', region: '99', ...count, requests: 2 },
  ]);
  expect(poland.regions.map(({ name }) => name)).toEqual(['Mazowieckie', 'Region 99']);
  const many = groupLocations(Array.from({ length: 30 }, (_, index) => ({ country: 'XX', region: `R${index}`, ...count })));
  expect(many[0].regions).toHaveLength(21);
  expect(many[0].regions.at(-1)).toMatchObject({ name: 'Other regions', requests: 10 });
});

it('merges old blocks into days without changing the 30-day totals', () => {
  const day = Math.floor(START / 86400000) * 86400;
  const old = day - 20 * 86400;
  const route = db.prepare('INSERT INTO traffic_route VALUES(?,?,1,0,100,10)');
  const location = db.prepare('INSERT INTO traffic_location VALUES(?,?,?,1,0,100)');
  const minute = db.prepare("INSERT INTO traffic_minute(minute,api,latency) VALUES(?,1,'[1]')");
  for (const block of [old, old + 600, old + 86400 - 600, day - 7 * 86400 + 600]) {
    route.run(block, 'GET /api/plugins');
    location.run(block, 'IN', 'MH');
    minute.run(block);
  }
  const before = report('30d');
  // Two workers prune on the same day.
  const workers = [traffic, create('two')];
  advance(60, workers);
  const blocks = (table) => db.prepare(`SELECT block, requests FROM ${table} WHERE block<? ORDER BY block`).all(day);
  for (const table of ['traffic_route', 'traffic_location']) {
    expect(blocks(table)).toEqual([
      { block: old, requests: 3 },
      { block: day - 7 * 86400 + 600, requests: 1 },
    ]);
  }
  const after = report('30d');
  expect(after.points[0].t % 86400000).toBe(0);
  expect(after.points.length).toBeGreaterThanOrEqual(120);
  for (const { totals, routes, countries } of [before, after]) {
    expect(totals.api).toBe(4);
    expect(routes[0]).toMatchObject({ requests: 4, bytesOut: 400, duration: 40 });
    expect(countries[0]).toMatchObject({ country: 'IN', requests: 4 });
  }
});

it('keeps the busiest endpoints when there are more than the list can hold', () => {
  const block = START / 1000;
  const insert = db.prepare('INSERT INTO traffic_route VALUES(?,?,?,0,100,10)');
  for (let index = 0; index < 160; index += 1) insert.run(block, `GET /api/${String(index).padStart(3, '0')}`, 1);
  insert.run(block, 'Website pages', 500);
  const { routes } = report('30d');
  expect(routes[0]).toMatchObject({ route: 'Website pages', requests: 500 });
  expect(routes.find(({ route }) => route === 'Other endpoints')).toMatchObject({ requests: 11 });
});
