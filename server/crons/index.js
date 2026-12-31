const { schedule } = require('./schedule');
const updateOrders = require('./updateOrders');
const updateEarnings = require('./updateEarnings');
const settleInterruptedEarnings = require('../lib/interruptedEarnings');
const cleanDb = require('./cleanDb');
const updateSponsors = require('./updateSponsors');
const updateRazorpayOrders = require('./updateRazorpayOrders');
const { syncStoreSales } = require('../lib/storeSales');
const log = require('../lib/log')('cron');

// Loaded by every cluster worker. Add jobs with `schedule`, which runs each of them in only one worker.
schedule('daily', '0 1 * * *', async () => {
  await updateOrders();
  await cleanDb();
  await updateSponsors();
  // Required lazily: the plugin API loads entities and routes the cron process doesn't otherwise need at start.
  await require('../apis/plugin')
    .sweepStagedFiles()
    .catch((error) => log.error('Staged plugin files not cleaned up', { error }));
});

// Marked as active together with the claim, so that a run that stops at any point is found and its developers are held.
schedule('monthly-earnings', '0 0 16 * *', updateEarnings, updateEarnings.begin);

// A run counts as interrupted when it gave no sign of life for 5 minutes.
schedule('interrupted-earnings', '7-59/15 * * * *', async () => {
  await settleInterruptedEarnings();
});

// Google updates its report several times a day.
schedule('store-sales', '20 */3 * * *', async () => {
  await syncStoreSales();
});

schedule('razorpay-sync', '*/15 * * * *', async () => {
  await updateRazorpayOrders();
});
