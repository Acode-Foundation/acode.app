const os = require('node:os');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { getTrafficDb } = require('./trafficDb');
const failedRequests = require('./failedRequests');
const log = require('./log')('traffic');
const { locate, groupLocations } = require('./trafficLocations');

/**
 * Counts requests, bandwidth, response times, countries and server load for the admin Traffic tab.
 * The server runs as a cluster, so every worker saves its counts to a shared SQLite file: 5-second steps for the
 * live view and totals per minute for a month. Reports add up all workers, whichever one answers.
 */

const STEP_MS = 5000;
const LIVE_STEPS = 60;
/** Time for all workers to save the step or minute that just ended, so that the latest numbers are complete. */
const SETTLE_MS = 1000;
/** A worker that hasn't saved anything for this long has stopped. */
const WORKER_TIMEOUT_MS = 16000;
const MINUTE = 60;
const ROUTE_BLOCK = 10 * MINUTE;
const DAY = 86400;
const KEEP_DAYS = 32;
/** Older 10-minute blocks of endpoints and countries are merged into one block per UTC day. */
const KEEP_BLOCKS_DAYS = 8;
/** Minutes kept for another try while the database can't be written. */
const MAX_UNSAVED_MINUTES = 60;
/** Upper limits in ms; a last slot counts everything slower. */
const LATENCY_LIMITS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
const MAX_ROUTES = 150;
const OTHER_ROUTES = 'Other endpoints';
/** `step` and `length` are in seconds. `align` moves the start back to a block that can be read in full. */
const RANGES = {
  '1h': { step: MINUTE, length: 60 * MINUTE },
  '24h': { step: 15 * MINUTE, length: 24 * 60 * MINUTE },
  '7d': { step: 120 * MINUTE, length: 7 * DAY },
  '30d': { step: 360 * MINUTE, length: 30 * DAY, align: DAY },
};
/** The admin panel's own updates, so counting them would measure the measurement. */
const OWN_PATH = /^\/api\/admin\/(?:live|failed-requests|logs)(?:[/?]|$)/i;
const SYNC_PATH = /^\/api\/settings-sync(?:[/?]|$)/i;

function createTraffic({ now = Date.now, getDb = getTrafficDb, sampleLoad = createLoadSampler(), worker } = {}) {
  const startedAt = now();
  const workerId = worker || `${process.pid}-${startedAt}`;
  /** @type {Map<number, object>} unsaved live steps by step number */
  const steps = new Map();
  /** @type {Map<number, object>} unsaved minutes by Unix minute start in seconds */
  const minutes = new Map();
  /** Bytes already counted on a connection, which serves many requests. */
  const sockets = new WeakMap();
  const failures = failedRequests.createFailureLog();
  let openRequests = 0;
  let prunedDay;
  let timer;

  function middleware(req, res, next) {
    const { socket, ip } = req;
    const own = OWN_PATH.test(req.originalUrl);
    const start = performance.now();
    let describe;
    if (!own) openRequests += 1;
    res.once('close', () => {
      try {
        const before = sockets.get(socket) || { read: 0, written: 0 };
        const current = { read: socket.bytesRead || 0, written: socket.bytesWritten || 0 };
        sockets.set(socket, current);
        if (own) return;
        openRequests -= 1;
        const route = routeLabel(req);
        const location = locate(ip);
        const duration = performance.now() - start;
        if (res.statusCode >= 400) {
          failures.add({ time: now(), status: res.statusCode, route, country: location.country, duration: Math.round(duration), ...describe() });
        }
        record({
          route,
          location,
          isApi: isApiRequest(req),
          status: res.statusCode,
          bytesIn: Math.max(0, current.read - before.read),
          bytesOut: Math.max(0, current.written - before.written),
          duration,
        });
      } catch (error) {
        log.error('Request not counted', { error });
      }
    });
    if (own) next();
    else describe = failedRequests.watch(req, res, next);
  }

  /** Which worker this is, for the Health tab. `number` is the one that pm2 gave it, and missing without a cluster. */
  function identity() {
    return { pid: process.pid, number: process.env.NODE_APP_INSTANCE ?? null, heapUsed: process.memoryUsage().heapUsed };
  }

  function record(entry) {
    const time = now();
    add(getBucket(steps, Math.floor(time / STEP_MS)), entry);
    add(getBucket(minutes, minuteOf(time)), entry);
  }

  /** Runs after every 5-second step: samples the load and saves what is finished. */
  function tick() {
    const time = now();
    const load = sampleLoad();
    const step = Math.floor(time / STEP_MS);
    addLoad(getBucket(steps, step - 1), load);
    addLoad(getBucket(minutes, minuteOf(time - STEP_MS)), load);
    save(time, step, load);
  }

  /** What can't be saved stays in memory, so the next tick tries again. */
  function save(time, currentStep, load) {
    const currentMinute = minuteOf(time);
    const finishedSteps = [...steps].filter(([step]) => step < currentStep);
    const finishedMinutes = [...minutes].filter(([minute]) => minute < currentMinute);
    // The minute that is still going is saved in parts, so that a restart, such as by a deploy, loses only seconds.
    const current = minutes.get(currentMinute);
    const day = Math.floor(currentMinute / DAY);
    try {
      const db = getDb();
      db.transaction(() => {
        const insertStep = db.prepare('INSERT OR REPLACE INTO traffic_live(step,worker,data) VALUES(?,?,?)');
        for (const [step, bucket] of finishedSteps) insertStep.run(step, workerId, serializeBucket(bucket));
        db.prepare('INSERT OR REPLACE INTO traffic_worker(worker,seen_at,data) VALUES(?,?,?)').run(
          workerId,
          time,
          JSON.stringify({ ...load, openRequests, startedAt, ...identity() }),
        );
        db.prepare('DELETE FROM traffic_live WHERE step<?').run(currentStep - LIVE_STEPS - 1);
        db.prepare('DELETE FROM traffic_worker WHERE seen_at<?').run(time - WORKER_TIMEOUT_MS);
        for (const [minute, bucket] of finishedMinutes) saveMinute(db, minute, bucket);
        if (current) saveMinute(db, currentMinute, current);
        failures.save(db);
        if (finishedMinutes.length && prunedDay !== day) prune(db, currentMinute);
      }).immediate();
      failures.clear();
      if (finishedMinutes.length) prunedDay = day;
      for (const [step] of finishedSteps) steps.delete(step);
      for (const [minute] of finishedMinutes) minutes.delete(minute);
      // Counts are added to the saved ones, but the load is an average of the whole minute.
      if (current) minutes.set(currentMinute, { ...createBucket(), cpu: current.cpu, memory: current.memory, samples: current.samples });
    } catch (error) {
      log.error('Traffic not saved', { error });
      for (const [step] of finishedSteps) if (step < currentStep - LIVE_STEPS) steps.delete(step);
      for (const [minute] of finishedMinutes) if (minute < currentMinute - MAX_UNSAVED_MINUTES * MINUTE) minutes.delete(minute);
    }
  }

  function start() {
    if (timer) return;
    // Workers save just after a step ends, so that their steps can be added up at the same time.
    const schedule = () => {
      timer = setTimeout(
        () => {
          schedule();
          tick();
        },
        STEP_MS - (now() % STEP_MS) + 50,
      );
      timer.unref();
    };
    schedule();
  }

  function report(range = 'live') {
    const history = Object.hasOwn(RANGES, range) ? RANGES[range] : null;
    if (range !== 'live' && !history) return null;
    const db = getDb();
    const time = now();
    const { points, routes, locations, latency } = history ? readHistory(db, history, minuteOf(time - SETTLE_MS)) : readLive(db, time);
    return {
      range,
      step: history ? history.step : STEP_MS / 1000,
      points,
      totals: summarize(points, latency),
      routes: [...routes].map(([route, totals]) => ({ route, ...totals })).sort((a, b) => b.requests - a.requests),
      countries: groupLocations(locations.values()),
      server: readServer(db, time),
    };
  }

  /** Failed requests with their reason, or null for an unknown range or kind. */
  function failed(range, kind) {
    return failedRequests.readFailures(getDb(), { range, kind, time: now() });
  }

  return { middleware, record, tick, start, report, failed };
}

function readLive(db, time) {
  const end = Math.floor((time - SETTLE_MS) / STEP_MS);
  const from = end - LIVE_STEPS;
  const total = createBucket();
  const buckets = new Map();
  for (const { step, data } of db.prepare('SELECT step, data FROM traffic_live WHERE step>=? AND step<?').all(from, end)) {
    const saved = JSON.parse(data);
    mergeBucket(getBucket(buckets, step), saved);
    mergeBucket(total, saved);
  }
  const points = Array.from({ length: LIVE_STEPS }, (_, index) => {
    const step = from + index;
    const bucket = buckets.get(step);
    // Without seconds the server wasn't running, which is not the same as no requests.
    return bucket ? createPoint(step * STEP_MS, STEP_MS / 1000, bucket) : { t: step * STEP_MS, seconds: 0 };
  });
  return { points, routes: total.routes, locations: total.locations, latency: total.latency };
}

/** Machine load from the worker that saved last, and the state of all running workers together. */
function readServer(db, time) {
  const workers = db
    .prepare('SELECT data FROM traffic_worker WHERE seen_at>=? ORDER BY seen_at DESC')
    .all(time - WORKER_TIMEOUT_MS)
    .map(({ data }) => JSON.parse(data));
  if (!workers.length) return { workers: 0, openRequests: 0 };
  // What a worker saved about itself alone is for the Health tab, which reads every worker.
  const { pid: _pid, number: _number, heapUsed: _heapUsed, loopMax: _loopMax, ...machine } = workers[0];
  const sum = (key) => workers.reduce((total, worker) => total + (worker[key] || 0), 0);
  return {
    ...machine,
    workers: workers.length,
    openRequests: sum('openRequests'),
    processMemory: sum('processMemory'),
    loopDelay: Math.max(...workers.map(({ loopDelay }) => loopDelay || 0)),
    startedAt: Math.max(...workers.map(({ startedAt }) => startedAt)),
  };
}

function readHistory(db, { step, length, align = step }, currentMinute) {
  const end = Math.floor(currentMinute / step) * step + step;
  const block = (seconds) => Math.floor(seconds / ROUTE_BLOCK) * ROUTE_BLOCK;
  const from = Math.floor((end - length) / align) * align;
  const latency = emptyLatency();
  const buckets = new Map();
  const rows = db.prepare('SELECT * FROM traffic_minute WHERE minute>=? AND minute<? ORDER BY minute').all(from, Math.min(end, currentMinute));
  for (const row of rows) {
    const key = Math.floor(row.minute / step) * step;
    if (!buckets.has(key)) buckets.set(key, { ...createBucket(), minutes: 0 });
    const bucket = buckets.get(key);
    bucket.minutes += 1;
    bucket.api += row.api;
    bucket.web += row.web;
    bucket.clientErrors += row.client_errors;
    bucket.serverErrors += row.server_errors;
    bucket.bytesIn += row.bytes_in;
    bucket.bytesOut += row.bytes_out;
    if (row.cpu !== null) addLoad(bucket, row);
    const counts = JSON.parse(row.latency);
    mergeLatency(bucket.latency, counts);
    mergeLatency(latency, counts);
  }
  const points = Array.from({ length: (end - from) / step }, (_, index) => {
    const key = from + index * step;
    const bucket = buckets.get(key);
    // Rates use the minutes that were recorded, so a restart or the current block doesn't look like a dip.
    return bucket ? createPoint(key * 1000, bucket.minutes * MINUTE, bucket) : { t: key * 1000, seconds: 0 };
  });
  const routes = new Map();
  const routeRows = db
    .prepare(`SELECT route, SUM(requests) AS requests, SUM(errors) AS errors, SUM(bytes_out) AS bytesOut, SUM(duration) AS duration
      FROM traffic_route WHERE block>=? AND block<? GROUP BY route ORDER BY SUM(requests) DESC`)
    .all(block(from), end);
  // The busiest first, because those over the limit are added up as other endpoints.
  for (const { route, ...totals } of routeRows) mergeRoute(routes, route, totals);
  const locations = db
    .prepare(`SELECT country, region, SUM(requests) AS requests, SUM(errors) AS errors, SUM(bytes_out) AS bytesOut
      FROM traffic_location WHERE block>=? AND block<? GROUP BY country, region`)
    .all(block(from), end);
  return { points, routes, locations, latency };
}

function saveMinute(db, minute, bucket) {
  const saved = db.prepare('SELECT latency FROM traffic_minute WHERE minute=?').get(minute);
  // Other workers, or this one a few seconds ago, may have saved the same minute.
  const latency = [...bucket.latency];
  if (saved) mergeLatency(latency, JSON.parse(saved.latency));
  db.prepare(`INSERT INTO traffic_minute(minute,api,web,client_errors,server_errors,bytes_in,bytes_out,latency,cpu,memory)
    VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(minute) DO UPDATE SET api=api+excluded.api, web=web+excluded.web, client_errors=client_errors+excluded.client_errors,
      server_errors=server_errors+excluded.server_errors, bytes_in=bytes_in+excluded.bytes_in, bytes_out=bytes_out+excluded.bytes_out,
      latency=excluded.latency, cpu=COALESCE(excluded.cpu,cpu), memory=COALESCE(excluded.memory,memory)`).run(
    minute,
    bucket.api,
    bucket.web,
    bucket.clientErrors,
    bucket.serverErrors,
    bucket.bytesIn,
    bucket.bytesOut,
    JSON.stringify(latency),
    average(bucket.cpu, bucket.samples),
    average(bucket.memory, bucket.samples),
  );
  const insertRoute = db.prepare(`INSERT INTO traffic_route(block,route,requests,errors,bytes_out,duration) VALUES(?,?,?,?,?,?)
    ON CONFLICT(block,route) DO UPDATE SET requests=requests+excluded.requests, errors=errors+excluded.errors,
      bytes_out=bytes_out+excluded.bytes_out, duration=duration+excluded.duration`);
  const block = Math.floor(minute / ROUTE_BLOCK) * ROUTE_BLOCK;
  for (const [route, { requests, errors, bytesOut, duration }] of bucket.routes) {
    insertRoute.run(block, route, requests, errors, bytesOut, Math.round(duration));
  }
  const insertLocation = db.prepare(`INSERT INTO traffic_location(block,country,region,requests,errors,bytes_out) VALUES(?,?,?,?,?,?)
    ON CONFLICT(block,country,region) DO UPDATE SET requests=requests+excluded.requests, errors=errors+excluded.errors,
      bytes_out=bytes_out+excluded.bytes_out`);
  for (const { country, region, requests, errors, bytesOut } of bucket.locations.values()) {
    insertLocation.run(block, country, region, requests, errors, bytesOut);
  }
}

function prune(db, currentMinute) {
  const cutoff = currentMinute - KEEP_DAYS * DAY;
  db.prepare('DELETE FROM traffic_minute WHERE minute<?').run(cutoff);
  db.prepare('DELETE FROM traffic_route WHERE block<?').run(cutoff);
  db.prepare('DELETE FROM traffic_location WHERE block<?').run(cutoff);
  failedRequests.pruneFailures(db, currentMinute, cutoff);
  mergeOldBlocks(db, (Math.floor(currentMinute / DAY) - KEEP_BLOCKS_DAYS) * DAY);
}

/** Every worker may run this: blocks that are merged already start at midnight and are left alone. */
function mergeOldBlocks(db, before) {
  const old = `block<? AND block%${DAY}<>0`;
  const day = `block/${DAY}*${DAY}`;
  db.prepare(`INSERT INTO traffic_route(block,route,requests,errors,bytes_out,duration)
    SELECT ${day},route,SUM(requests),SUM(errors),SUM(bytes_out),SUM(duration) FROM traffic_route WHERE ${old} GROUP BY 1,route
    ON CONFLICT(block,route) DO UPDATE SET requests=requests+excluded.requests, errors=errors+excluded.errors,
      bytes_out=bytes_out+excluded.bytes_out, duration=duration+excluded.duration`).run(before);
  db.prepare(`INSERT INTO traffic_location(block,country,region,requests,errors,bytes_out)
    SELECT ${day},country,region,SUM(requests),SUM(errors),SUM(bytes_out) FROM traffic_location WHERE ${old} GROUP BY 1,country,region
    ON CONFLICT(block,country,region) DO UPDATE SET requests=requests+excluded.requests, errors=errors+excluded.errors,
      bytes_out=bytes_out+excluded.bytes_out`).run(before);
  db.prepare(`DELETE FROM traffic_route WHERE ${old}`).run(before);
  db.prepare(`DELETE FROM traffic_location WHERE ${old}`).run(before);
}

function createBucket() {
  return {
    api: 0,
    web: 0,
    clientErrors: 0,
    serverErrors: 0,
    bytesIn: 0,
    bytesOut: 0,
    latency: emptyLatency(),
    routes: new Map(),
    locations: new Map(),
    cpu: 0,
    memory: 0,
    samples: 0,
  };
}

function getBucket(buckets, key) {
  if (!buckets.has(key)) buckets.set(key, createBucket());
  return buckets.get(key);
}

function add(bucket, { route, location = { country: '', region: '' }, isApi, status, bytesIn, bytesOut, duration }) {
  bucket[isApi ? 'api' : 'web'] += 1;
  if (status >= 500) bucket.serverErrors += 1;
  else if (status >= 400) bucket.clientErrors += 1;
  bucket.bytesIn += bytesIn;
  bucket.bytesOut += bytesOut;
  const slot = LATENCY_LIMITS.findIndex((limit) => duration <= limit);
  bucket.latency[slot === -1 ? LATENCY_LIMITS.length : slot] += 1;
  mergeRoute(bucket.routes, route, { requests: 1, errors: Number(status >= 400), bytesOut, duration });
  mergeLocation(bucket.locations, { ...location, requests: 1, errors: Number(status >= 400), bytesOut });
}

function mergeLocation(locations, { country, region, requests, errors, bytesOut }) {
  const key = `${country}-${region}`;
  if (!locations.has(key)) locations.set(key, { country, region, requests: 0, errors: 0, bytesOut: 0 });
  const totals = locations.get(key);
  totals.requests += requests;
  totals.errors += errors;
  totals.bytesOut += bytesOut;
}

function serializeBucket(bucket) {
  return JSON.stringify({ ...bucket, routes: [...bucket.routes], locations: [...bucket.locations.values()] });
}

/** @param {object} saved A parsed `serializeBucket` result */
function mergeBucket(target, saved) {
  for (const key of ['api', 'web', 'clientErrors', 'serverErrors', 'bytesIn', 'bytesOut', 'cpu', 'memory', 'samples']) target[key] += saved[key];
  mergeLatency(target.latency, saved.latency);
  for (const [route, totals] of saved.routes) mergeRoute(target.routes, route, totals);
  for (const totals of saved.locations) mergeLocation(target.locations, totals);
}

function addLoad(bucket, { cpu, memory }) {
  bucket.cpu += cpu;
  bucket.memory += memory;
  bucket.samples += 1;
}

/** Route names are a fixed set, but the cap keeps a surprise from growing memory and the table. */
function mergeRoute(routes, route, { requests, errors, bytesOut, duration }) {
  const name = routes.has(route) || routes.size < MAX_ROUTES ? route : OTHER_ROUTES;
  const totals = routes.get(name) || { requests: 0, errors: 0, bytesOut: 0, duration: 0 };
  totals.requests += requests;
  totals.errors += errors;
  totals.bytesOut += bytesOut;
  totals.duration += duration;
  routes.set(name, totals);
}

function createPoint(t, seconds, bucket) {
  const { api, web, clientErrors, serverErrors, bytesIn, bytesOut, latency, cpu, memory, samples } = bucket;
  return {
    t,
    seconds,
    api,
    web,
    clientErrors,
    serverErrors,
    bytesIn,
    bytesOut,
    p50: percentile(latency, 0.5),
    p95: percentile(latency, 0.95),
    cpu: average(cpu, samples),
    memory: average(memory, samples),
  };
}

function summarize(points, latency) {
  const sum = (key) => points.reduce((total, point) => total + (point[key] || 0), 0);
  return {
    seconds: sum('seconds'),
    api: sum('api'),
    web: sum('web'),
    clientErrors: sum('clientErrors'),
    serverErrors: sum('serverErrors'),
    bytesIn: sum('bytesIn'),
    bytesOut: sum('bytesOut'),
    p50: percentile(latency, 0.5),
    p95: percentile(latency, 0.95),
  };
}

function emptyLatency() {
  return new Array(LATENCY_LIMITS.length + 1).fill(0);
}

function mergeLatency(target, counts) {
  for (let i = 0; i < target.length; i += 1) target[i] += counts[i] || 0;
}

/**
 * Estimates a percentile in ms from a histogram, assuming an even spread within each slot.
 * @returns {number | null} Null without requests
 */
function percentile(counts, share) {
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (!total) return null;
  const target = total * share;
  let passed = 0;
  for (const [slot, count] of counts.entries()) {
    if (count && passed + count >= target) {
      const low = LATENCY_LIMITS[slot - 1] || 0;
      const high = LATENCY_LIMITS[slot] ?? low;
      return Math.round((low + (high - low) * ((target - passed) / count)) * 10) / 10;
    }
    passed += count;
  }
  return LATENCY_LIMITS.at(-1);
}

function average(sum, count) {
  return count ? Math.round((sum / count) * 10) / 10 : null;
}

function minuteOf(time) {
  return Math.floor(time / 60000) * MINUTE;
}

function isApiRequest(req) {
  return /^\/api(?:[/?]|$)/i.test(req.originalUrl);
}

/** Names a request by its route pattern, so IDs, emails and search text in URLs are never stored. */
function routeLabel(req) {
  if (req.method === 'OPTIONS') return 'OPTIONS (CORS preflight)';
  const pattern = [req.route?.path].flat()[0];
  // Read by its admin tab (adminSync.js), so also refused requests are named, and failed ones although Express has reset their `baseUrl`.
  const isSync = SYNC_PATH.test(req.originalUrl);
  if (typeof pattern !== 'string' && isSync) return `${req.method} /api/settings-sync (refused)`;
  if (typeof pattern !== 'string') return isApiRequest(req) ? 'API: refused or not found' : 'Website: redirected or refused';
  if (!isApiRequest(req)) {
    if (pattern === '*path') return 'Website pages';
    if (pattern === '/:filename') return 'Website files (scripts, styles, images)';
  }
  let base = (req.baseUrl || '').toLowerCase();
  if (!base && isApiRequest(req)) {
    // Express has reset it after an unhandled error, but it is the start of the address. All of them are /api/<name>.
    const pathname = req.originalUrl.split('?')[0].toLowerCase().replace(/\/+$/, '');
    base = pathname === `/api${pattern}` ? '/api' : pathname.match(/^\/api\/[\w-]+/)?.[0] || '/api';
  }
  return `${req.method} ${base}${pattern === '/' && base ? '' : pattern}`.slice(0, 120);
}

/** Load of the whole machine, except `processMemory` and `loopDelay`, which are this process. */
function createLoadSampler() {
  let previous = cpuTimes();
  let loop;
  return () => {
    if (!loop) {
      loop = monitorEventLoopDelay({ resolution: 20 });
      loop.enable();
    }
    const current = cpuTimes();
    const total = current.total - previous.total;
    const cpu = total > 0 ? (1 - (current.idle - previous.idle) / total) * 100 : 0;
    previous = current;
    const loopDelay = loop.percentile(99) / 1e6;
    // The 99th percentile leaves out a single long pause, which is what a visitor waits for.
    const loopMax = loop.max / 1e6;
    loop.reset();
    const totalMemory = os.totalmem();
    const usedMemory = totalMemory - os.freemem();
    return {
      cpu: Math.round(cpu * 10) / 10,
      memory: Math.round((usedMemory / totalMemory) * 1000) / 10,
      usedMemory,
      totalMemory,
      processMemory: process.memoryUsage.rss(),
      loopDelay: Math.round(loopDelay * 10) / 10,
      loopMax: Math.round(loopMax * 10) / 10,
      loadAverage: os.loadavg()[0],
      cores: os.cpus().length,
    };
  };
}

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const { times } of os.cpus()) {
    idle += times.idle;
    for (const time of Object.values(times)) total += time;
  }
  return { idle, total };
}

module.exports = { createTraffic, percentile, routeLabel, traffic: createTraffic() };
