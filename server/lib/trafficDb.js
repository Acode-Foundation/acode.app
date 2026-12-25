const path = require('node:path');
const Database = require('better-sqlite3');
const { TABLE: FAILURE_TABLE } = require('./failedRequests');

/**
 * Traffic of all cluster workers. It has its own file, so that frequent writes never lock the main database,
 * and it can be deleted while the server is stopped to clear the history. No user, IP address or
 * query string is stored.
 *
 * - `traffic_live`: one JSON bucket per worker for each of the last 5-second steps
 * - `traffic_worker`: the latest state of each running worker
 * - `traffic_minute`: totals per minute (Unix time in seconds); `latency` is a JSON histogram
 * - `traffic_route`, `traffic_location`: totals in 10-minute blocks, merged into days after a week. `route` is a pattern such as `GET /api/plugin/:id`
 * - `traffic_failure`: failed requests with their reason and latest examples, see failedRequests.js
 */
const TABLES = `
CREATE TABLE IF NOT EXISTS traffic_live (
  step INTEGER NOT NULL,
  worker TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY(step, worker)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS traffic_worker (
  worker TEXT PRIMARY KEY,
  seen_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS traffic_minute (
  minute INTEGER PRIMARY KEY,
  api INTEGER NOT NULL DEFAULT 0,
  web INTEGER NOT NULL DEFAULT 0,
  client_errors INTEGER NOT NULL DEFAULT 0,
  server_errors INTEGER NOT NULL DEFAULT 0,
  bytes_in INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  latency TEXT NOT NULL,
  cpu REAL,
  memory REAL
);
CREATE TABLE IF NOT EXISTS traffic_route (
  block INTEGER NOT NULL,
  route TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  duration INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(block, route)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS traffic_location (
  block INTEGER NOT NULL,
  country TEXT NOT NULL,
  region TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(block, country, region)
) WITHOUT ROWID;
${FAILURE_TABLE}`;

let shared;

function openTrafficDb(file) {
  // A short wait, because it blocks the worker. The recorder tries again 5 seconds later.
  const db = new Database(file, { timeout: 250 });
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.exec(TABLES);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function getTrafficDb() {
  shared ??= openTrafficDb(path.resolve(__dirname, '../../data/traffic.sqlite3'));
  return shared;
}

module.exports = { openTrafficDb, getTrafficDb };
