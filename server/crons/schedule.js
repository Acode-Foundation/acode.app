const { CronJob } = require('cron');
const CronRun = require('../entities/cronRun');
const log = require('../lib/log')('cron');

/** Waits between attempts to claim a run while the database is locked. */
const RETRY_MS = [1000, 2000, 4000, 8000];

/**
 * Runs a job in one process only. Every cluster worker calls this for the same scheduled time, and the first one
 * to add the row in the shared database runs the task. No worker is special, so it doesn't matter which are up.
 * A run that fails or is interrupted is not repeated: the earnings run may already have saved some of its work.
 * @param {string} job
 * @param {Date} scheduledAt the planned time, which is the same in every worker, not the current time
 * @param {(started?: any) => Promise<void>} task gets what `onClaim` returned
 * @param {() => any} [onClaim] writes to the database in the same transaction as the claim, so that a process that
 * stops right after it still leaves a trace of the run
 * @returns {Promise<boolean>} whether this process ran it
 */
async function runOnce(job, scheduledAt, task, onClaim) {
  const slot = scheduledAt.toISOString().replace(/\.\d+Z$/, 'Z');
  const claimed = await claim(job, slot, onClaim);
  if (!claimed) return false;

  let failure = null;
  try {
    await task(claimed.started);
  } catch (error) {
    failure = error?.message || String(error);
    throw error;
  } finally {
    try {
      CronRun.finish(job, slot, failure);
    } catch (error) {
      log.error('End of a job not recorded', { job, error });
    }
  }
  return true;
}

async function claim(job, slot, onClaim) {
  for (let attempt = 0; ; attempt++) {
    try {
      return CronRun.claim(job, slot, onClaim);
    } catch (error) {
      if (attempt >= RETRY_MS.length) throw new Error(`Could not claim cron job ${job} (${slot}), so it was not run here: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS[attempt]));
    }
  }
}

/**
 * @param {string} job name in the cron_run table; renaming it during a rolling restart can run it twice
 * @param {string} cronTime
 * @param {(started?: any) => Promise<void>} task
 * @param {() => any} [onClaim] see `runOnce`
 */
function schedule(job, cronTime, task, onClaim) {
  let planned;
  const cron = new CronJob(cronTime, async () => {
    // Remembered from when the timer was set, so a worker that is late still claims the run it was meant for.
    const scheduledAt = planned;
    planned = cron.nextDate().toJSDate();
    await runOnce(job, scheduledAt, task, onClaim);
  });
  planned = cron.nextDate().toJSDate();
  cron.start();
  if (!cron.isActive) log.error('Job not scheduled', { job });
  return cron;
}

module.exports = { runOnce, schedule };
