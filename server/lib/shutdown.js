const cluster = require('node:cluster');
const log = require('./log')('server');

/** Less than `kill_timeout` in ecosystem.config.cjs, after which pm2 ends the worker itself. */
const WAIT_MS = 25_000;
/** A connection that is kept open is idle again after each answer, and the server only closes those that are idle. */
const IDLE_CHECK_MS = 250;
/**
 * How long a cluster worker stays at least. The primary process may have passed a connection to it that it has not
 * read yet. A worker that is still there sends it back and another one gets it; from one that is gone, it is never
 * answered.
 */
const HAND_OVER_MS = 300;

/**
 * Lets a worker end what it has begun before it stops, so that a deploy (`pm2 reload`) cuts no request: the server
 * takes no new connections, which the other workers get, answers the requests that are open, and then exits.
 * @param {object} [options]
 * @param {number} [options.waitMs] after this it exits with requests open
 * @param {number} [options.handOverMs] it stays at least this long, see `HAND_OVER_MS`
 * @param {(code: number) => void} [options.exit]
 * @param {{ on: (signal: string, listener: () => void) => void }} [options.signals]
 */
function createShutdown({
  waitMs = WAIT_MS,
  handOverMs = cluster.isWorker ? HAND_OVER_MS : 0,
  exit = (code) => process.exit(code),
  signals = process,
} = {}) {
  let stopping = false;
  let open = 0;

  /** Counts open requests, and tells clients not to use a connection again once the worker is stopping. */
  function middleware(_req, res, next) {
    open += 1;
    res.once('close', () => {
      open -= 1;
    });
    if (stopping) res.setHeader('Connection', 'close');
    next();
  }

  /**
   * @param {import('node:http').Server} server
   * @param {Array<() => unknown>} [closers] end what else keeps connections or work open, and may return a promise
   * to wait for
   */
  function watch(server, closers = []) {
    const stop = (signal) => {
      // A second signal is someone who doesn't want to wait.
      if (stopping) return exit(1);
      stopping = true;
      end(server, closers).then(
        () => exit(0),
        (error) => {
          log.error('Worker not stopped cleanly', { error, signal });
          exit(1);
        },
      );
    };
    for (const signal of ['SIGINT', 'SIGTERM']) signals.on(signal, () => stop(signal));
    return stop;
  }

  async function end(server, closers) {
    let idle;
    let timer;
    const closed = new Promise((resolve) => {
      server.close(resolve);
      idle = setInterval(() => server.closeIdleConnections(), IDLE_CHECK_MS);
    });
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, waitMs, true);
    });
    const handedOver = handOverMs && new Promise((resolve) => setTimeout(resolve, handOverMs));
    try {
      const work = Promise.all([closed, handedOver, ...closers.map((close) => close())]).then(() => false);
      if (await Promise.race([work, late])) log.warn('Worker stopped before everything ended', { requests: open, waited: waitMs });
    } finally {
      clearInterval(idle);
      clearTimeout(timer);
    }
  }

  return { middleware, watch, isStopping: () => stopping };
}

module.exports = { createShutdown, WAIT_MS, HAND_OVER_MS };
