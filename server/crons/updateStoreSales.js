const ActiveRun = require('../entities/activeRun');
const { syncStoreSales } = require('../lib/storeSales');

/** Marked as active meanwhile, so that the Revenue tab can say that sales are being loaded. */
module.exports = async function updateStoreSales() {
  ActiveRun.removeStopped(ActiveRun.STORE_SALES);
  // The run after a start can still be going at the next planned time.
  if (ActiveRun.isActive(ActiveRun.STORE_SALES)) return;
  const run = ActiveRun.start(ActiveRun.STORE_SALES);
  try {
    await syncStoreSales();
  } finally {
    run.finish();
  }
};
