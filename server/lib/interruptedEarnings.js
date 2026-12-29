const moment = require('moment');
const ActiveRun = require('../entities/activeRun');
const Plugin = require('../entities/plugin');
const UserEarnings = require('../entities/userEarnings');
const db = require('./db');
const earningsReview = require('./earningsReview');
const pluginOwnership = require('./pluginOwnership');
const sendEmail = require('./sendEmail');
const log = require('./log')('earnings');

/**
 * Settles monthly earnings runs whose process stopped halfway, such as by a restart. Later runs only calculate their
 * own month, so they would pay the developers that the run did not reach without that month. Each of them is held
 * until the month is saved, by running it again or by recalculating it on the admin page, and the admin is emailed.
 * Safe to repeat: the run stays listed until both are done.
 * @param {object} [options]
 * @param {boolean} [options.duringRun] called by a new run, which is active itself
 */
async function settleInterruptedEarnings({ duringRun = false } = {}) {
  // It may be the same month, run again. If this one stops too, it is settled as well.
  if (!duringRun && ActiveRun.isActive(ActiveRun.EARNINGS)) return;

  for (const run of ActiveRun.interrupted(ActiveRun.EARNINGS)) {
    const [year, month] = run.detail.split(':').map(Number);
    const missing = await holdUnsaved(year, month);
    try {
      await notify(year, month, missing);
    } catch (error) {
      // Payouts are safe already. The email is tried again with the next check.
      log.error('Email about an interrupted earnings run not sent', { month: `${year}-${month + 1}`, error });
      continue;
    }
    ActiveRun.remove(run);
  }
}

/**
 * Holds every developer who could have earned something in a month that is not saved for them.
 * @param {number} year
 * @param {number} month month (0-11)
 * @returns {Promise<number[]>} their ids
 */
async function holdUnsaved(year, month) {
  const start = moment({ year, month }).format('YYYY-MM-DD');
  const end = moment({ year, month }).add(1, 'month').format('YYYY-MM-DD');
  const users = await Plugin.getUsersWithPlugin(start);
  const isSaved = db.prepare(`SELECT 1 FROM ${UserEarnings.table} WHERE user_id = ? AND year = ? AND month = ?`);
  const pluginsUntil = db.prepare('SELECT id FROM plugin WHERE user_id = ? AND created_at < ?');
  // The list has today's owners, who may have published or received their first plugin after the month.
  const hadPlugin = (id) => {
    const current = pluginsUntil.all(id, end).map((plugin) => plugin.id);
    const { whole, partial } = pluginOwnership.periods(id, current, start, end);
    return whole.length + partial.length > 0;
  };
  const missing = [];
  for (const { id } of users) {
    if (isSaved.get(id, year, month) || !hadPlugin(id)) continue;
    // Refreshing a hold that is there already does no harm.
    await earningsReview.hold(id, year, month, earningsReview.RUN_FAILED);
    missing.push(id);
  }
  return missing;
}

function notify(year, month, missing) {
  const name = moment({ year, month }).format('MMMM YYYY');
  const message = missing.length
    ? `The earnings run for <strong>${name}</strong> did not finish cleanly, probably because the server restarted.
      The month is not saved for <strong>${missing.length}</strong> developers, and their payouts are on hold until it is.<br><br>
      To finish it, run this on the server: <code>node server/lib/updateEarnings ${year} ${month}</code><br>
      You can also recalculate single developers under Earnings holds in the admin panel.`
    : `The earnings run for <strong>${name}</strong> did not finish cleanly, but the month is saved for every developer.
      Payouts that it did not create are created by the next run.`;
  return sendEmail(process.env.ADMIN_EMAIL || 'me@ajitkumar.dev', process.env.ADMIN_NAME || 'Admin', 'Monthly earnings run was interrupted', message);
}

module.exports = Object.assign(settleInterruptedEarnings, { holdUnsaved });
