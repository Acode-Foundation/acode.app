const crypto = require('node:crypto');
const moment = require('moment');
const Plugin = require('../entities/plugin');
const Payment = require('../entities/payment');
const downloadReport = require('./downloadGr');
const calcEarnings = require('./calcEarnings');
const UserEarnings = require('../entities/userEarnings');
const PaymentMethod = require('../entities/paymentMethod');
const PurchaseOrder = require('../entities/purchaseOrder');
const sendEmail = require('./sendEmail');
const AppConfig = require('../entities/appConfig');
const ActiveRun = require('../entities/activeRun');
const earningsReview = require('./earningsReview');
const settleInterruptedEarnings = require('./interruptedEarnings');
const log = require('./log')('earnings');
const { PAYMENT_METHOD_LABELS, PAYPAL, getPaymentMethodType, isPaymentMethodTypeAvailable } = require('../../shared/paymentMethods');

if (require.main === module) runFromCommandLine(process.argv[2], process.argv[3]);

/**
 * Runs a finished month again: node server/lib/updateEarnings <year> <month (0-11)>
 */
async function runFromCommandLine(yearArg, monthArg) {
  try {
    const path = require('node:path');
    const { config } = require('dotenv');
    config({ path: path.resolve(__dirname, '../.env') });
    const year = Number(yearArg);
    const month = Number(monthArg);
    if (!yearArg || !monthArg || !Number.isInteger(year) || year < 1970 || !Number.isInteger(month) || month < 0 || month > 11) {
      throw new Error('Usage: updateEarnings <year> <month (0-11)>');
    }
    if (!moment({ year, month }).isBefore(moment().startOf('month'))) throw new Error('Only a finished month can be run.');
    // A rerun rewrites the month of every developer, without the downloads that were deleted. It does not use
    // the kept earnings of held months, because other developers have none; recalculate those months instead.
    if (!require('./downloadHistory').isComplete(year, month)) {
      throw new Error('Some download records of this month have already been deleted. Nothing was changed.');
    }
    await require('../lib/gapis')();
    // It logs its own errors.
    await updateEarnings(year, month).catch(() => {
      process.exitCode = 1;
    });
  } catch (error) {
    log.error('Earnings run not started', { error });
    process.exitCode = 1;
  }
  // A request that Google never answered would keep the process open. Emails still have time to be sent.
  setTimeout(() => process.exit(), 60_000).unref();
}

/**
 * Get previous month and year
 * @param {number} year Year
 * @param {number} month Month (0-11)
 */
function previous(year, month) {
  if (month === 0) {
    return [year - 1, 11];
  }
  return [year, month - 1];
}

/**
 * Marks a run as active, without doing anything else yet.
 * @param {number} [year] default: the year of last month
 * @param {number} [month] month (0-11), default: last month
 */
function begin(year, month) {
  if (year === undefined || month === undefined) {
    const now = moment();
    [year, month] = previous(now.year(), now.month());
  }
  return { year, month, run: ActiveRun.start(ActiveRun.EARNINGS, `${year}:${month}`) };
}

/**
 * Update earnings for given month and year
 * @param {number} [yearArg] YYYY year (default: the year of last month)
 * @param {number} [monthArg] month (0-11) (default: last month)
 * @param {object} [options]
 * @param {() => Promise<void>} [options.prepare] done first, as a part of the run
 * @param {ReturnType<typeof begin>} [options.started] a run that was marked already; its month is used
 */
async function updateEarnings(yearArg, monthArg, { prepare, started } = {}) {
  // Before anything is read, so that transfers and recalculations in every process wait from here on.
  const { year, month, run } = started ?? begin(yearArg, monthArg);
  let reachedUsers = false;
  // Set when a month could neither be saved nor held. The run is then left as interrupted, and the next check holds it.
  let abandoned = false;
  try {
    // Holds developers that an earlier run missed, before this one could pay them without that month.
    await settleInterruptedEarnings({ duringRun: true });
    await prepare?.();
    const [previousYear, previousMonth] = previous(year, month);
    const report = await downloadReport(year, month + 1);
    const reportOfPreviousMonth = await downloadReport(previousYear, previousMonth + 1);
    await assertReported(year, month, report, reportOfPreviousMonth);

    // Include adjacent report entries for the same order. Invalid entries from either
    // month intentionally hold its developer rather than risk a partial settlement.
    const len = reportOfPreviousMonth.length;
    for (let i = 0; i < len; i++) {
      report.push(reportOfPreviousMonth[i]);
    }

    // Mark before any row is written: rows saved from here on exclude pending orders.
    await earningsReview.markPendingExcluded(moment.utc().format('YYYY-MM-DD HH:mm:ss'));
    // Includes developers who transferred their plugins away, so their share before the move is paid.
    const users = await Plugin.getUsersWithPlugin(moment({ year, month }).format('YYYY-MM-DD'));
    const indexedReport = calcEarnings.indexReport(report);
    const heldUsers = [];
    const holdReasons = [];
    const failedUsers = [];
    const failures = [];
    const threshold = await AppConfig.getPaymentThreshold();

    reachedUsers = true;
    for (const user of users) {
      run.keepAlive();
      const progress = { saved: false };
      try {
        await processUser(user, progress);
      } catch (error) {
        // Do not let one developer block the others. A payout is created completely or not at all.
        if (progress.saved && error.code === 'EARNINGS_UNDER_REVIEW') {
          // Held after the balance was calculated. The month is saved, so the next run pays it.
          heldUsers.push(user.id);
          holdReasons.push(error.message);
          continue;
        }

        log.error('Developer failed in the earnings run', { user: user.id, error });
        failedUsers.push(user.id);
        failures.push(`User ${user.id}: ${error.message}`);
        if (!progress.saved) await holdUnsavedMonth(user.id);
      }
    }

    log.info('Earnings run went through all developers', {
      month: `${year}-${month + 1}`,
      developers: users.length,
      held: heldUsers.length,
      failed: failedUsers.length,
    });

    const problems = [];
    if (heldUsers.length) {
      const others = users.length > heldUsers.length + failedUsers.length ? 'Other users completed; review' : 'Review';
      // Developers held for the same month have the same reason.
      const reasons = [...new Set(holdReasons)].join(' ');
      problems.push(
        `Earnings completed with holds for users: ${heldUsers.join(', ')}. ${others} held users and payment links before a targeted retry. ${reasons}`,
      );
    }
    if (failedUsers.length) {
      problems.push(`Earnings failed unexpectedly for users: ${failedUsers.join(', ')}. ${summarize(failures)}`);
    }
    if (problems.length) throw new Error(problems.join(' '));

    async function processUser(user, progress) {
      const { payment_method_id, email, name } = user;
      let earnings;
      try {
        await earningsReview.assertRecalculable(user.id, year, month);
        earnings = await calcEarnings.total(year, month, user, indexedReport);
      } catch (error) {
        if (earningsReview.CALCULATION_CODES.includes(error.code)) {
          await earningsReview.hold(user.id, year, month, error.code);
        } else if (error.code !== 'EARNINGS_UNDER_REVIEW') {
          throw error;
        }
        heldUsers.push(user.id);
        holdReasons.push(error.message);
        return;
      }

      const [row] = await UserEarnings.get([
        [UserEarnings.USER_ID, user.id],
        [UserEarnings.YEAR, year],
        [UserEarnings.MONTH, month],
      ]);

      if (row) {
        await UserEarnings.update([UserEarnings.AMOUNT, earnings], [UserEarnings.ID, row.id]);
      } else {
        await UserEarnings.insert(
          [UserEarnings.USER_ID, user.id],
          [UserEarnings.YEAR, year],
          [UserEarnings.MONTH, month],
          [UserEarnings.AMOUNT, earnings],
        );
      }

      progress.saved = true;
      // Clear only after this month's result has been saved. Other held months
      // still make the aggregate incomplete and must prevent payout initiation.
      await earningsReview.clearCalculated(user.id, year, month);
      let unpaidEarnings;
      try {
        if (payment_method_id) {
          // unpaid() checks for holds itself. Catch that check here too, so a
          // hold found during balance loading does not skip later developers.
          unpaidEarnings = await calcEarnings.unpaid(user);
        } else {
          await earningsReview.assertClear(user.id);
        }
      } catch (error) {
        if (error.code !== 'EARNINGS_UNDER_REVIEW') throw error;
        heldUsers.push(user.id);
        holdReasons.push(error.message);
        return;
      }

      if (!payment_method_id) return;

      const { ids: earningIds, earnings: unpaid, from, to } = unpaidEarnings;

      if (unpaid < threshold) return;

      const [paymentMethod] = await PaymentMethod.get([PaymentMethod.ID, payment_method_id]);
      if (!paymentMethod) {
        sendEmail(
          email,
          name,
          'Payment method not found',
          'Your earnings have reached the payment threshold. Please add a payment method to receive your payments.',
        ).catch((err) => log.error('Payment method email not sent', { user: user.id, error: err }));
        return;
      }

      const methodType = getPaymentMethodType(paymentMethod);
      const paypalEnabled = methodType === PAYPAL && (await AppConfig.isPayPalEnabled());
      if (!isPaymentMethodTypeAvailable(methodType, { paypalEnabled })) {
        sendEmail(
          email,
          name,
          'Payment method not available',
          `Your earnings have reached the payment threshold, but payouts to your default payment method (${PAYMENT_METHOD_LABELS[methodType] || methodType}) are currently unavailable. Please set another payment method as your default to receive your payments.`,
        ).catch((err) => log.error('Payment method email not sent', { user: user.id, error: err }));
        return;
      }

      const paymentId = crypto.randomInt(1, 2147483647);

      Payment.initiate({
        id: paymentId,
        userId: user.id,
        amount: unpaid,
        paymentMethodId: payment_method_id,
        dateFrom: from.format('YYYY-MM-DD'),
        dateTo: to.format('YYYY-MM-DD'),
        earningIds,
      });
    }

    // Later runs only calculate their own month. Without a hold they would pay this developer
    // without the month that could not be saved.
    async function holdUnsavedMonth(userId) {
      try {
        await earningsReview.hold(userId, year, month, earningsReview.RUN_FAILED);
      } catch (error) {
        log.error('Earnings of a developer not held', { user: userId, error });
        abandoned = true;
        failures.push(`User ${userId} could NOT be held; run ${year}-${month + 1} again before the next payout.`);
      }
    }
  } catch (error) {
    // Let the cron wrapper send its existing failure alert without terminating the server.
    if (!reachedUsers) await holdEveryone(error);
    log.error('Earnings run failed or needs a review', { month: `${year}-${month + 1}`, error });
    throw error;
  } finally {
    if (abandoned) run.abandon();
    else run.finish();
  }

  // The run failed for all developers at once, and the next one would pay them without this month.
  async function holdEveryone(error) {
    try {
      const { length } = await settleInterruptedEarnings.holdUnsaved(year, month);
      if (length) {
        error.message += `. The month is not saved for ${length} developers, so their payouts are on hold. Run it again on the server: node server/lib/updateEarnings ${year} ${month}`;
      }
    } catch (holdError) {
      log.error('Developers of a failed earnings run not held', { month: `${year}-${month + 1}`, error: holdError });
      abandoned = true;
      error.message += `. The developers could NOT be held yet; run ${year}-${month + 1} again before the next payout.`;
    }
  }
}

/**
 * An order without a report entry is counted with an estimate, which can be more than Google pays. That is meant for single
 * orders, so a month with Google sales is not calculated without its reports. In a month without any, they may be missing.
 * The report of the month before must exist, and may only be empty if it had none. `recalculateEarnings` refuses the same.
 */
async function assertReported(year, month, report, reportOfPreviousMonth) {
  if (report.length && reportOfPreviousMonth.length) return;
  const start = moment({ year, month });
  const previousStart = moment(start).subtract(1, 'month');
  const hasSales = (from) => PurchaseOrder.hasGoogleSales(from.format('YYYY-MM-DD'), moment(from).add(1, 'month').format('YYYY-MM-DD'));
  if (!(await hasSales(start))) return;

  const unavailable = [];
  if (!report.length) unavailable.push(start.format('YYYY-MM'));
  if (reportOfPreviousMonth.missing || (!reportOfPreviousMonth.length && (await hasSales(previousStart)))) {
    unavailable.push(previousStart.format('YYYY-MM'));
  }
  if (!unavailable.length) return;
  throw new Error(
    `${start.format('YYYY-MM')} has Google Play sales, but Google's earnings report of ${unavailable.join(' and ')} is missing or empty`,
  );
}

/** Keeps the alert readable when everything fails for the same reason. */
function summarize(messages, limit = 20) {
  const rest = messages.length - limit;
  // The most important messages are about developers that could not be held.
  const urgent = messages.filter((message) => message.includes('could NOT be held'));
  const others = messages.filter((message) => !urgent.includes(message));
  return [...urgent, ...others].slice(0, limit).join(' ') + (rest > 0 ? ` And ${rest} more, see the server log.` : '');
}

/**
 * Whether a run is calculating and paying earnings right now, in any process: another cluster worker or the command
 * line. Call it inside an immediate transaction, or a run in another process may start right after the answer.
 */
updateEarnings.isRunning = () => ActiveRun.isActive(ActiveRun.EARNINGS);

updateEarnings.begin = begin;

module.exports = updateEarnings;
