const User = require('../entities/user');
const Sponsor = require('../entities/sponsor');
const Payment = require('../entities/payment');
const plugin = require('../entities/plugin');
const { createDashboardStats } = require('./adminDashboardContract');
const { getPluginSalesInr } = require('./adminDashboardMetrics');
const { getSponsorWhereClause } = require('./sponsorScope');
const { summarizeEvents } = require('./proEvents');
const promotions = require('./promotions');
const { traffic } = require('./traffic');
const { getLogDb, newestLine } = require('./logDb');
const { trafficInterval } = require('../../shared/trafficIntervals');

async function getDashboardStats() {
  const sponsorCutoff = new Date().toISOString();
  const [users, plugins, activeSponsors, expiredSponsors, [{ total: pluginDownloads }], { total: pluginSales }, [{ total: amountPaid }]] =
    await Promise.all([
      User.count(),
      plugin.count([plugin.STATUS, plugin.STATUS_DELETED, '<>']),
      Sponsor.count(getSponsorWhereClause(Sponsor, 'active', sponsorCutoff)),
      Sponsor.count(getSponsorWhereClause(Sponsor, 'expired', sponsorCutoff)),
      plugin.get(['SUM(downloads) as total'], []),
      getPluginSalesInr(),
      Payment.get(['SUM(amount) as total'], [Payment.STATUS, Payment.STATUS_PAID]),
    ]);
  return createDashboardStats({ users, plugins, sponsors: activeSponsors + expiredSponsors, amountPaid, pluginSales, pluginDownloads });
}

function getPromotionCounts() {
  const rows = [...promotions.listPromotions(false), ...promotions.listPromotions(true)];
  return {
    requests: promotions.requestAnalytics(),
    promotions: rows.map(({ id }) => ({ id, analytics: promotions.analytics(id) })),
  };
}

/**
 * What the admin panel can watch. `interval` is the number of ms between updates, which are only sent when
 * something changed. `read` returns null for an invalid parameter.
 */
const TOPICS = {
  traffic: { interval: trafficInterval, read: (range) => traffic.report(range) },
  promotions: { interval: () => 10000, read: getPromotionCounts },
  subscriptions: { interval: () => 10000, read: () => summarizeEvents() },
  dashboard: { interval: () => 30000, read: getDashboardStats },
  // Only says that there is something new. The tab loads it with its filters.
  logs: { interval: () => 2000, read: () => ({ newest: newestLine(getLogDb()) }) },
};

module.exports = { TOPICS, getDashboardStats };
