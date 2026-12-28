const crypto = require('node:crypto');
const WorkLock = require('../entities/workLock');
const { createKeyedLock } = require('./pluginScanner');
const log = require('./log')('db');

const HEARTBEAT_MS = 15 * 1000;
const POLL_MS = 100;
const RELEASE_RETRY_MS = 1000;

/** Another process took the lock over, so this one must not change anything more. */
class LockLostError extends Error {
  code = 'LOCK_LOST';

  constructor(name) {
    super(`The lock ${name} was taken over by another process`);
  }
}

/**
 * @typedef {object} HeldLock
 * @property {() => void} renew Throws `LockLostError` if the lock was taken over. Call it after slow work, right before
 * a change that needs the lock: a process that was stalled for minutes may have lost it without noticing.
 */

/**
 * Runs tasks one at a time per key across all processes that share the database (cluster workers), and in arrival
 * order within one process. Works the same with a single process.
 *
 * The lock is a row in `work_lock` that is kept fresh by a heartbeat, not an open transaction, so tasks may wait for
 * files and the network. A lock whose process died is free at once; one without a heartbeat is free after
 * `WorkLock.STALE_MS`. Tasks must not take the same key again.
 * @param {string} scope separates the keys of different locks
 */
function createProcessLock(scope) {
  const inOrder = createKeyedLock();

  /**
   * @template T
   * @param {string} key
   * @param {(lock: HeldLock) => Promise<T>} task
   * @returns {Promise<T>}
   */
  function withLock(key, task) {
    return inOrder(key, async () => {
      const name = `${scope}:${key}`;
      const owner = crypto.randomUUID();
      while (!WorkLock.take(name, owner)) await new Promise((resolve) => setTimeout(resolve, POLL_MS * (0.5 + Math.random())));
      return hold(name, owner, task);
    });
  }

  /**
   * Runs the task only if no process holds the lock now.
   * @param {string} key
   * @param {(lock: HeldLock) => Promise<void>} task
   * @returns {Promise<boolean>} whether it ran
   */
  withLock.ifFree = async (key, task) => {
    const name = `${scope}:${key}`;
    const owner = crypto.randomUUID();
    if (!WorkLock.take(name, owner)) return false;
    await hold(name, owner, task);
    return true;
  };

  return withLock;
}

async function hold(name, owner, task) {
  const heartbeat = setInterval(() => {
    try {
      WorkLock.renew(name, owner);
    } catch (error) {
      log.warn('Lock not renewed', { lock: name, error });
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();
  const renew = () => {
    if (!WorkLock.renew(name, owner)) throw new LockLostError(name);
  };

  try {
    return await task({ renew });
  } finally {
    clearInterval(heartbeat);
    release(name, owner);
  }
}

/** Never throws, since the task is already done. Tried again until the row would count as stale anyway. */
function release(name, owner, giveUpAt = Date.now() + WorkLock.STALE_MS) {
  try {
    WorkLock.release(name, owner);
  } catch (error) {
    log.warn('Lock not released', { lock: name, error });
    if (Date.now() < giveUpAt) setTimeout(release, RELEASE_RETRY_MS, name, owner, giveUpAt).unref();
  }
}

module.exports = { createProcessLock, LockLostError };
