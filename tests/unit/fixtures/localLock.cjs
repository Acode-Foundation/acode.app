const { createKeyedLock } = require('../../../server/lib/pluginScanner');

/** Stands in for `createProcessLock` where only one process takes part, so no lock table is needed. */
module.exports = function createLocalLock() {
  const inOrder = createKeyedLock();
  return (key, task) => inOrder(key, () => task({ renew() {} }));
};
