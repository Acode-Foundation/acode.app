const { VerificationException, VerificationStatus } = require('@apple/app-store-server-library');

/** Why a notification of a store isn't accepted. The stores send it again later, except the sandbox of the App Store. */
class StoreNotificationError extends Error {
  /**
   * @param {401 | 503} status 401 if it isn't from the store or not for us, 503 if that can't be checked, or the purchase can't be acknowledged, right now
   * @param {string} message goes into the answer and the failure log, so nothing of the notification may be in it
   * @param {unknown} [cause]
   */
  constructor(status, message, cause) {
    super(message, { cause });
    this.status = status;
  }

  /** Only codes and names for the log, because messages can contain what was sent. */
  get reason() {
    const causes = [this.cause, this.cause?.cause].filter(Boolean);
    return causes.map((cause) => (cause instanceof VerificationException ? VerificationStatus[cause.status] : (cause.code ?? cause.name))).join(' ');
  }
}

module.exports = StoreNotificationError;
