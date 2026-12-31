const { runMissed, schedule } = require('./schedule');
const updateOrders = require('./updateOrders');
const updateEarnings = require('./updateEarnings');
const settleInterruptedEarnings = require('../lib/interruptedEarnings');
const cleanDb = require('./cleanDb');
const updateSponsors = require('./updateSponsors');
const updateRazorpayOrders = require('./updateRazorpayOrders');
const updateStoreSales = require('./updateStoreSales');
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

// Google updates its report several times a day. The Revenue tab has no sales of the stores before the first run.
const STORE_SALES_TIME = '20 */3 * * *';
schedule('store-sales', STORE_SALES_TIME, updateStoreSales);
runMissed('store-sales', STORE_SALES_TIME, updateStoreSales);

schedule('razorpay-sync', '*/15 * * * *', async () => {
  await updateRazorpayOrders();
});

// Only on a server where Litestream copies the database to a bucket (docs/backups.md).
// A check that a deploy or a restart of the server interrupted or skipped is repeated, or nobody would notice a day
// without one.
if (process.env.BACKUP_CHECK === 'true') {
  const BACKUP_CHECK_TIME = '40 4 * * *';
  schedule('backup-check', BACKUP_CHECK_TIME, require('./backupCheck'));
  runMissed('backup-check', BACKUP_CHECK_TIME, require('./backupCheck'));
}
