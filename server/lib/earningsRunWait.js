const { CronTime } = require('cron');

/** When the monthly earnings run starts: on the 16th at midnight, in the time of the server. */
const EARNINGS_TIME = '0 0 16 * *';
/**
 * How close to that start a deploy may go on. The run takes minutes and is not repeated, and a worker that a deploy
 * replaces has 25 seconds to end it. So once the check has passed, no run may start until all workers are replaced.
 * pm2 does that within about 3 minutes, which its own timeouts limit (ecosystem.config.cjs).
 */
const BEFORE_MS = 10 * 60_000;
/** A worker may take this long to claim the run, which marks it as running. Its retries take 15 seconds. */
const AFTER_MS = 2 * 60_000;
/** Less than the time that the workflow gives a deploy. */
const LIMIT_MS = 25 * 60_000;
const PAUSE_MS = 15_000;

/** @returns {boolean} whether a planned time of `cronTime` is at most `before` ahead or `after` ago */
function isNear(cronTime, now = Date.now(), before = BEFORE_MS, after = AFTER_MS) {
  return new CronTime(cronTime).getNextDateFrom(new Date(now - after)).toMillis() <= now + before;
}

/**
 * Waits until no monthly earnings run is going or about to start, so that a deploy can replace the workers.
 * @param {object} options
 * @param {() => boolean} options.isRunning
 * @param {() => void} [options.onWait] called once if it has to wait
 * @param {string} [options.cronTime]
 * @param {number} [options.limit]
 * @param {number} [options.pause]
 * @returns {Promise<boolean>} false if it gave up
 */
async function waitForEarningsRun({ isRunning, onWait, cronTime = EARNINGS_TIME, limit = LIMIT_MS, pause = PAUSE_MS }) {
  const giveUpAt = Date.now() + limit;
  let waited = false;
  while (isRunning() || isNear(cronTime)) {
    if (Date.now() > giveUpAt) return false;
    if (!waited) onWait?.();
    waited = true;
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
  return true;
}

module.exports = { waitForEarningsRun, isNear, EARNINGS_TIME, BEFORE_MS, AFTER_MS, LIMIT_MS };
