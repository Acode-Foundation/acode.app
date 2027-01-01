const path = require('node:path');
const { createBackupCheck } = require('../lib/backupCheck');
const { createNotifier } = require('../lib/cronNotifier');
const db = require('../lib/db');
const log = require('../lib/log')('backup');
// Creates the table that the check writes to.
require('../entities/appConfig');

// The first failure is emailed, because the next check is a day later.
const notifier = createNotifier('Backup check', { threshold: 1 });
const check = createBackupCheck({ db, file: path.resolve(__dirname, '../../data/db.sqlite3') });

module.exports = async () => {
  try {
    log.info('Database restored from its backup and checked', await check());
    notifier.success();
  } catch (error) {
    notifier.failure(error);
  }
};
