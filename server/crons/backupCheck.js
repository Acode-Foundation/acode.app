const path = require('node:path');
const { createBackupCheck } = require('../lib/backupCheck');
const { createNotifier } = require('../lib/cronNotifier');
const db = require('../lib/db');
const log = require('../lib/log')('backup');
const BackupCheckResult = require('../entities/backupCheckResult');
// Creates the table that the check writes to.
require('../entities/appConfig');

// The first failure is emailed, because the next check is a day later.
const notifier = createNotifier('Backup check', { threshold: 1 });
const check = createBackupCheck({ db, file: path.resolve(__dirname, '../../data/db.sqlite3') });

/** For the Backups tab of the admin panel. The check and its alert must not depend on it. */
function record(save) {
  try {
    save();
  } catch (error) {
    log.warn('Result of the backup check not saved', { error });
  }
}

module.exports = async () => {
  try {
    const result = await check();
    log.info('Database restored from its backup and checked', result);
    record(() => BackupCheckResult.addSuccess(result));
    notifier.success();
  } catch (error) {
    record(() => BackupCheckResult.addFailure(error));
    notifier.failure(error);
  }
};
