const Entity = require('./entity');
const db = require('../lib/db');
const isRunning = require('../lib/isRunning');
const log = require('../lib/log')('db');

// Long runs that other processes have to know about: cluster workers, and scripts started by hand.
const table = `CREATE TABLE IF NOT EXISTS active_run (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  pid INTEGER NOT NULL,
  detail TEXT,
  seen_at INTEGER NOT NULL
)`;

class ActiveRun extends Entity {
  /** The monthly earnings run. Its detail is `year:month`, with months from 0 to 11. */
  EARNINGS = 'earnings';
  STORE_SALES = 'store-sales';
  HEARTBEAT_MS = 30 * 1000;
  /** A process that stopped without finishing no longer counts after this time. */
  STALE_MS = 5 * 60 * 1000;

  constructor() {
    super(table);
  }

  /**
   * Marks a run as active until `finish` is called.
   * @param {string} name
   * @param {string} [detail] what the run works on, for `interrupted`
   * @returns {{ keepAlive: () => void, finish: () => void, abandon: () => void }} Call `keepAlive` in loops that only await
   * database queries: those never let the heartbeat timer run. `abandon` leaves the run to be found by `interrupted`.
   */
  start(name, detail = null) {
    let seenAt = Date.now();
    const { lastInsertRowid: id } = db
      .prepare('INSERT INTO active_run (name, pid, detail, seen_at) VALUES (?, ?, ?, ?)')
      .run(name, process.pid, detail, seenAt);

    // Problems with the marker must not stop the run itself.
    const attempt = (action) => {
      try {
        action();
      } catch (error) {
        log.error('Active run not updated', { run: name, error });
      }
    };
    const beat = () =>
      attempt(() => {
        seenAt = Date.now();
        // Added again if another process took it for stopped.
        db.prepare(
          `INSERT INTO active_run (id, name, pid, detail, seen_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET seen_at = excluded.seen_at WHERE name = excluded.name AND pid = excluded.pid`,
        ).run(id, name, process.pid, detail, seenAt);
      });
    const timer = setInterval(beat, this.HEARTBEAT_MS);
    timer.unref();

    return {
      keepAlive: () => {
        if (Date.now() - seenAt >= this.HEARTBEAT_MS) beat();
      },
      abandon: () => clearInterval(timer),
      finish: () => {
        clearInterval(timer);
        attempt(() => db.prepare('DELETE FROM active_run WHERE id = ? AND name = ? AND pid = ?').run(id, name, process.pid));
      },
    };
  }

  /** Runs that never reached `finish`: their process stopped. They stay listed until they are removed. */
  interrupted(name) {
    return db.prepare('SELECT * FROM active_run WHERE name = ? AND seen_at <= ? ORDER BY id').all(name, Date.now() - this.STALE_MS);
  }

  /** Forgets an interrupted run, unless it turned out to be only stalled and went on. */
  remove({ id, seen_at: seenAt }) {
    db.prepare('DELETE FROM active_run WHERE id = ? AND seen_at = ?').run(id, seenAt);
  }

  /** Forgets runs whose process stopped, also a moment ago. Not for runs that `interrupted` has to find. */
  removeStopped(name) {
    for (const run of db.prepare('SELECT * FROM active_run WHERE name = ?').all(name)) {
      if (run.seen_at <= Date.now() - this.STALE_MS || !isRunning(run.pid)) this.remove(run);
    }
  }

  /** Whether any process is doing this run now. To act on it safely, call it inside an immediate transaction. */
  isActive(name) {
    return Boolean(db.prepare('SELECT 1 FROM active_run WHERE name = ? AND seen_at > ? LIMIT 1').get(name, Date.now() - this.STALE_MS));
  }
}

module.exports = new ActiveRun();
