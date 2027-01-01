const { CronJob, CronTime } = require('cron');
const CronRun = require('../entities/cronRun');
const log = require('../lib/log')('cron');

/** Waits between attempts to claim a run while the database is locked. */
const RETRY_MS = [1000, 2000, 4000, 8000];
/** A worker that crashes at the start must not claim a run, and pages come first. */
const START_DELAY = 30_000;
const HOUR = 3_600_000;

/** @type {Set<CronJob>} */
const jobs = new Set();
/** @type {Set<NodeJS.Timeout>} */
const timers = new Set();
/** @type {Set<Promise<boolean>>} */
const running = new Set();
let stopped = false;
/** Every job of this process with its time, also when none is started (`--check`). @type {Map<string, string>} */
const jobTimes = new Map();

/**
 * Runs a job in one process only. Every cluster worker calls this for the same scheduled time, and the first one
 * to add the row in the shared database runs the task. No worker is special, so it doesn't matter which are up.
 * A run that fails or is interrupted is not repeated: the earnings run may already have saved some of its work.
 * @param {string} job
 * @param {Date} scheduledAt the planned time, which is the same in every worker, not the current time
 * @param {(started?: any) => Promise<void>} task gets what `onClaim` returned
 * @param {() => any} [onClaim] writes to the database in the same transaction as the claim, so that a process that
 * stops right after it still leaves a trace of the run
 * @param {boolean} [repeat] see `runMissed`
 * @returns {Promise<boolean>} whether this process ran it
 */
async function runOnce(job, scheduledAt, task, onClaim, repeat) {
  // A worker that is stopping would be ended in the middle of it. The other workers claim this time.
  if (stopped) return false;
  const run = claimAndRun(job, scheduledAt, task, onClaim, repeat);
  running.add(run);
  try {
    return await run;
  } finally {
    running.delete(run);
  }
}

async function claimAndRun(job, scheduledAt, task, onClaim, repeat) {
  const slot = scheduledAt.toISOString().replace(/\.\d+Z$/, 'Z');
  const claimed = await claim(job, slot, onClaim, repeat);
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

async function claim(job, slot, onClaim, repeat) {
  for (let attempt = 0; ; attempt++) {
    try {
      return CronRun.claim(job, slot, onClaim, repeat);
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
  jobTimes.set(job, cronTime);
  let next;
  const cron = new CronJob(cronTime, async () => {
    // Remembered from when the timer was set, so a worker that is late still claims the run it was meant for.
    const scheduledAt = next;
    next = cron.nextDate().toJSDate();
    await runOnce(job, scheduledAt, task, onClaim);
  });
  next = cron.nextDate().toJSDate();
  // Not after `stopAll`, which is also how `node server/main --check` loads the jobs without running any.
  if (stopped) return cron;
  cron.start();
  if (!cron.isActive) log.error('Job not scheduled', { job });
  jobs.add(cron);
  return cron;
}

/**
 * Runs a job soon after the start if its last planned time was missed, such as when the job is new or the server was down, or
 * once more if that run was interrupted, such as by a deploy. Only for jobs that may run at any time and repeat their work. A
 * run that failed is not repeated.
 * @param {string} job
 * @param {string} cronTime the same as for `schedule`
 * @param {() => Promise<void>} task
 */
function runMissed(job, cronTime, task) {
  if (stopped) return;
  const timer = setTimeout(() => {
    timers.delete(timer);
    runOnce(job, lastPlanned(cronTime), task, undefined, true).catch((error) => log.error('Missed run of a job failed', { job, error }));
  }, START_DELAY);
  timer.unref();
  timers.add(timer);
}

/**
 * For when the worker stops: it starts no job anymore, here or later.
 * @returns {Promise<void>} when the jobs that are running have ended. A deploy waits for them only for a while (see
 * `server/lib/shutdown.js`), and a job that takes longer is interrupted as before.
 */
async function stopAll() {
  stopped = true;
  for (const cron of jobs) cron.stop();
  jobs.clear();
  for (const timer of timers) clearTimeout(timer);
  timers.clear();
  await Promise.allSettled([...running]);
}

/** The package only knows the next time, so this looks further and further back. */
function lastPlanned(cronTime) {
  const time = new CronTime(cronTime);
  const now = Date.now();
  let last;
  for (let back = HOUR; !last; back *= 2) {
    for (let next = time.getNextDateFrom(new Date(now - back)); next.toMillis() <= now; next = time.getNextDateFrom(next)) last = next;
  }
  return last.toJSDate();
}

/**
 * The jobs that this process has, for the admin panel. Every worker loads the same ones.
 * @returns {{ name: string, cronTime: string, next: number | null }[]} `next` is the time of the next run, in ms
 */
function listJobs() {
  return [...jobTimes].map(([name, cronTime]) => ({ name, cronTime, next: nextRun(cronTime) }));
}

function nextRun(cronTime) {
  try {
    return new CronTime(cronTime).sendAt().toMillis();
  } catch {
    return null;
  }
}

module.exports = { listJobs, runMissed, runOnce, schedule, stopAll };
