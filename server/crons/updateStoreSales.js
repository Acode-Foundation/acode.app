const { createProcessLock } = require('../lib/processLock');
const { syncStoreSales } = require('../lib/storeSales');

const withLock = createProcessLock('cron');

/**
 * The run after a start can still be going at the next planned time, which then waits for it. It is not skipped, because it
 * would count as finished, and nothing would load the rest if the other one is interrupted. The Revenue tab reads the lock to
 * say that sales are being loaded.
 */
module.exports = () => withLock('store-sales', () => syncStoreSales());
