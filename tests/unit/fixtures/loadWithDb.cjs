const { createRequire } = require('node:module');
const path = require('node:path');
const Database = require('better-sqlite3');

const SERVER = path.resolve(__dirname, '../../../server');

/**
 * Loads server modules with their own connection to a test database instead of data/db.sqlite3. Each call gets fresh
 * copies of the modules, so two calls behave like two cluster workers.
 * @param {string} dbFile
 * @param {Record<string, any>} [stubs] more modules to replace, by their path in server/
 */
module.exports = function loadWithDb(dbFile, stubs = {}) {
  const load = createRequire(path.join(SERVER, 'main.js'));
  const cache = require.cache;
  for (const file of Object.keys(cache)) if (file.startsWith(SERVER + path.sep)) delete cache[file];

  const db = new Database(dbFile);
  for (const [name, exports] of Object.entries({ 'lib/db.js': db, ...stubs })) {
    const file = path.join(SERVER, name);
    cache[file] = { id: file, filename: file, loaded: true, exports };
  }
  return { db, load: (name) => load(path.join(SERVER, name)) };
};
