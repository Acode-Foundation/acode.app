const CronAlert = require('../entities/cronAlert');
const sendEmail = require('./sendEmail');
const log = require('./log')('cron');

/**
 * Emails the admin after several failures in a row, and once more when the job works again. The count is kept in the
 * database, because the runs of one job are spread over the cluster workers.
 */
class CronNotifier {
  constructor(label, { threshold = 3, cooldownMs = 24 * 60 * 60 * 1000 } = {}) {
    this.label = label;
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
    // Only used while the database can't be written, which must not silence the alert.
    this.localFailures = 0;
    this.localEmailTime = 0;
    this.adminEmail = process.env.ADMIN_EMAIL || 'me@ajitkumar.dev';
    this.adminName = process.env.ADMIN_NAME || 'Admin';
  }

  success() {
    this.localFailures = 0;
    let failures;
    try {
      failures = CronAlert.reset(this.label);
    } catch (error) {
      log.warn('Failure count of a job not reset', { job: this.label, error });
      return;
    }
    if (failures >= this.threshold) {
      sendEmail(
        this.adminEmail,
        this.adminName,
        `${this.label} cron recovered`,
        `The <strong>${this.label}</strong> cron job has recovered and is now running successfully after ${failures} consecutive failures.`,
      ).catch(() => {});
    }
  }

  failure(error) {
    const message = error?.message || String(error);
    const { failures, mayEmail } = this.#count();

    log.error('Job failed', { job: this.label, failures, error });

    if (mayEmail) {
      sendEmail(
        this.adminEmail,
        this.adminName,
        `${this.label} cron failing`,
        `The <strong>${this.label}</strong> cron job has failed <strong>${failures}</strong> times in a row.<br><br>Latest error: ${message}`,
      ).catch(() => {});
    }
  }

  #count() {
    this.localFailures++;
    try {
      const failures = CronAlert.addFailure(this.label);
      return { failures, mayEmail: failures >= this.threshold && CronAlert.claimEmail(this.label, this.cooldownMs) };
    } catch (error) {
      log.warn('Failure count of a job not saved', { job: this.label, error });
      const now = Date.now();
      const mayEmail = this.localFailures >= this.threshold && now - this.localEmailTime > this.cooldownMs;
      if (mayEmail) this.localEmailTime = now;
      return { failures: this.localFailures, mayEmail };
    }
  }
}

function createNotifier(label, options) {
  return new CronNotifier(label, options);
}

module.exports = { CronNotifier, createNotifier };
