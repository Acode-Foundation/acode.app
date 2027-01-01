const { google } = require('googleapis');
const { config } = require('dotenv');
const path = require('node:path');
const moment = require('moment');
const setAuth = require('../lib/gapis');
const acknowledgeSales = require('../lib/acknowledgeSales');
const { refundMissed } = require('../lib/refundPurchase');
const updateOrders = require('../lib/updateOrders');
const notifyByEmail = require('../lib/notifyByEmail');
const log = require('../lib/log')('cron');

module.exports = async () => {
  try {
    config({ path: path.resolve(__dirname, '../.env'), quiet: true });
    await setAuth();

    const now = moment();
    const date = now.date();
    let startMonth = now.month();
    let startYear = now.year();
    const endMonth = startMonth;
    const endYear = startYear;

    if (date < 16) {
      startMonth -= 1;
      if (startMonth < 0) {
        startMonth = 11;
        startYear -= 1;
      }
    }

    const startDate = moment({ year: startYear, month: startMonth }).startOf('month').format('YYYY-MM-DD');
    const endDate = moment({ year: endYear, month: endMonth }).endOf('month').format('YYYY-MM-DD');
    const androidpublisher = google.androidpublisher('v3');
    // None may stop the others.
    const results = await Promise.allSettled([
      updateOrders(startDate, endDate, google),
      acknowledgeSales(androidpublisher),
      refundMissed(androidpublisher),
    ]);
    const problems = results.filter(({ status }) => status === 'rejected').map(({ reason }) => reason.message);
    if (problems.length) throw new Error(problems.join(' '));
    notifyByEmail('dellevenjack+notification@gmail.com', 'Ajit Kumar', 'Daily cron job completed', 'Cron job completed successfully');
  } catch (error) {
    notifyByEmail('me@ajitkumar.dev', 'Ajit Kumar', 'Daily cron job failed', `Cron job failed, ${error.message}`);
    log.error('Daily order sync failed', { error });
    // Passed on, so that the run is saved as failed and the admin panel doesn't call it good.
    throw error;
  }
};
