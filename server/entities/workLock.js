const os = require('node:os');
const Entity = require('./entity');
const db = require('../lib/db');

// One row per lock held right now, by any process that uses this database. See lib/processLock.js.
const table = `CREATE TABLE IF NOT EXISTS work_lock (
  name TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  pid INTEGER NOT NULL,
  host TEXT NOT NULL,
  seen_at INTEGER NOT NULL
)`;

const HOST = os.hostname();

/** Every method is a single statement or a few, never a transaction that stays open while the lock is held. */
class WorkLock extends Entity {
  /** A lock without a heartbeat for this long is given up, even if a process with its pid is running. */
  STALE_MS = 5 * 60 * 1000;

  constructor() {
    super(table);
  }

  /**
   * Takes the lock if it is free or its holder is gone.
   * @param {string} name
   * @param {string} owner unique for each time the lock is taken
   * @returns {boolean} whether `owner` holds it now
   */
  take(name, owner) {
    // Read first: waiting processes try often, and only a write would block others.
    const held = db.prepare('SELECT * FROM work_lock WHERE name = ?').get(name);
    if (!held) {
      return (
        db
          .prepare('INSERT INTO work_lock (name, owner, pid, host, seen_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO NOTHING')
          .run(name, owner, process.pid, HOST, Date.now()).changes === 1
      );
    }
    if (!this.#isAbandoned(held)) return false;
    // Only if it is still the row that was read, so of several waiting processes one gets it.
    return (
      db
        .prepare('UPDATE work_lock SET owner = ?, pid = ?, host = ?, seen_at = ? WHERE name = ? AND owner = ? AND seen_at = ?')
        .run(owner, process.pid, HOST, Date.now(), name, held.owner, held.seen_at).changes === 1
    );
  }

  /** Records that the holder is still working. Returns false if the lock is no longer its own. */
  renew(name, owner) {
    return db.prepare('UPDATE work_lock SET seen_at = ? WHERE name = ? AND owner = ?').run(Date.now(), name, owner).changes === 1;
  }

  release(name, owner) {
    db.prepare('DELETE FROM work_lock WHERE name = ? AND owner = ?').run(name, owner);
  }

  #isAbandoned({ pid, host, seen_at: seenAt }) {
    if (seenAt <= Date.now() - this.STALE_MS) return true;
    // A process of this machine that is gone can't come back, so there is no need to wait.
    return host === HOST && !isRunning(pid);
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

module.exports = new WorkLock();
