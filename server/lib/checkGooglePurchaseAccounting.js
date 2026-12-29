const moment = require('moment');
const Plugin = require('../entities/plugin');
const UserEarnings = require('../entities/userEarnings');
const earningsReview = require('./earningsReview');
const pluginOwnership = require('./pluginOwnership');
const log = require('./log')('store');

const REVIEW_CODE = 'GOOGLE_PURCHASE_REVIEW_REQUIRED';

/**
 * Runs before a pending Google purchase is completed. Completion moves the order
 * into the current month, so check whether its original month may already have
 * counted it. An ambiguous month holds the developer's earnings for review
 * without rejecting a validated purchase; invalid dates or storage errors still fail.
 * @returns {Promise<{userId: number, year: number, month: number} | null>} the month held for review
 */
module.exports = async function checkGooglePurchaseAccounting(order) {
  const date = order.created_at ? moment.utc(order.created_at) : moment.invalid();
  if (!date.isValid()) {
    const error = new Error(`Purchase requires an accounting review. Please contact Acode support. Reference: ${order.id}.`);
    error.code = REVIEW_CODE;
    throw error;
  }

  const [plugin] = await Plugin.get([Plugin.USER_ID, Plugin.CREATED_AT], [Plugin.ID, order.plugin_id]);
  if (plugin?.user_id == null) {
    log.error('Google purchase belongs to no developer, review its plugin', { purchase: order.id, plugin: order.plugin_id });
    return null;
  }
  // The original month belongs to whoever owned the plugin then, which may not be the owner now.
  const userId = pluginOwnership.ownerAt(order.plugin_id, date.format('YYYY-MM-DD HH:mm:ss'), plugin);
  if (userId == null) {
    log.error('Google purchase is older than its plugin, review it by hand', { purchase: order.id, plugin: order.plugin_id });
    return null;
  }

  const year = date.year();
  const month = date.month();
  const recorded = await UserEarnings.for('internal').get(
    [UserEarnings.ID, UserEarnings.CREATED_AT],
    [
      [UserEarnings.USER_ID, userId],
      [`CAST(${UserEarnings.YEAR} AS INTEGER)`, year],
      [`CAST(${UserEarnings.MONTH} AS INTEGER)`, month],
    ],
  );
  if (!recorded.length) return null;

  // Rows first created after pending orders were excluded never counted this order.
  // updated_at is not used: marking a legacy row paid also bumps it.
  const excludedSince = await earningsReview.pendingExcludedSince();
  const cutoff = parseTimestamp(excludedSince);
  // Every matching row must be safe, including legacy duplicates and unknown dates.
  if (
    cutoff.isValid() &&
    recorded.every((row) => {
      const created = parseTimestamp(row.created_at);
      return created.isValid() && !created.isBefore(cutoff);
    })
  )
    return null;

  // Legacy totals cannot prove whether this pending order was counted. Hold the
  // original month (even if already paid) so its developer is reviewed before
  // any further payout could count the sale twice.
  await earningsReview.hold(userId, year, month, REVIEW_CODE, {
    id: order.id,
    orderId: order.order_id || null,
    pluginId: order.plugin_id,
    createdAt: date.format('YYYY-MM-DD HH:mm:ss'),
  });
  log.error('Earnings held, a Google purchase may have been counted already', { purchase: order.id, user: userId, year, month: month + 1 });
  return { userId, year, month };
};

function parseTimestamp(value) {
  return typeof value === 'string' ? moment.utc(value, ['YYYY-MM-DD HH:mm:ss', moment.ISO_8601], true) : moment.invalid();
}
