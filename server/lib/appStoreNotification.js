const { InAppOwnershipType, VerificationException, VerificationStatus } = require('@apple/app-store-server-library');
const { tokenEnvironment, verifier } = require('./appleSponsorPurchase');
const StoreNotificationError = require('./storeNotificationError');
const storeEventTime = require('./storeEventTime');
const log = require('./log')('store');

const MAX_LENGTH = 100_000;

module.exports = { logAppStoreEvent, readAppStoreNotification };

/**
 * Checks that Apple signed a notification for this app.
 * @param {unknown} signedPayload
 * @param {object} [options]
 * @param {boolean} [options.online] Without it, the certificates only had to be valid when it was signed. Only for old
 * notifications that Apple itself has just sent
 * @returns {Promise<object>} the notification with its `environment`, and its `transaction` if it has one, or
 * a `transactionError` if that can't be read
 * @throws {StoreNotificationError}
 */
async function readAppStoreNotification(signedPayload, { online = true } = {}) {
  if (typeof signedPayload !== 'string' || !signedPayload || signedPayload.length > MAX_LENGTH) {
    throw new StoreNotificationError(401, 'Not signed by the App Store.');
  }
  const environment = tokenEnvironment(signedPayload);
  const notification = await verifyNotification(signedPayload, environment, online);
  return { ...notification, environment, ...(await readTransaction(notification.data?.signedTransactionInfo, environment, online)) };
}

/** Never the transaction id, as for Google Play. `ONE_TIME_CHARGE` is a purchase. */
function logAppStoreEvent({ notificationType, subtype, data, signedDate, environment, transaction }) {
  let product = data?.signedTransactionInfo && 'unreadable transaction';
  if (transaction) {
    const isShared = transaction.inAppOwnershipType === InAppOwnershipType.FAMILY_SHARED;
    product = isShared ? `${transaction.productId} (family sharing)` : transaction.productId;
  }
  log.info('App Store event', { event: notificationType, subtype, product, environment, time: storeEventTime(signedDate) });
}

async function verifyNotification(signedPayload, environment, online) {
  try {
    return await verifier(environment, online).verifyAndDecodeNotification(signedPayload);
  } catch (error) {
    const status = error instanceof VerificationException ? error.status : undefined;
    if (status === VerificationStatus.INVALID_APP_IDENTIFIER || status === VerificationStatus.INVALID_ENVIRONMENT) {
      throw new StoreNotificationError(401, 'Signed by the App Store, but for another app or environment.', error);
    }
    // The second status is also that of a wrong signature.
    const unchecked = status === VerificationStatus.RETRYABLE_VERIFICATION_FAILURE || status === VerificationStatus.VERIFICATION_FAILURE;
    if (unchecked && (await isSigned(signedPayload, environment))) {
      throw new StoreNotificationError(503, 'The certificates of the App Store can’t be checked right now.', error);
    }
    throw new StoreNotificationError(401, 'Not signed by the App Store.', error);
  }
}

/**
 * Checks without asking Apple whether the certificates were revoked, so this only tells what could not be checked from what is
 * forged. Nothing may be accepted because of it.
 */
async function isSigned(signedPayload, environment) {
  try {
    await verifier(environment, false).verifyAndDecodeNotification(signedPayload);
    return true;
  } catch {
    return false;
  }
}

/** The notification is already known to be genuine here, so it must not get lost if only its transaction can't be read. */
async function readTransaction(signedTransaction, environment, online) {
  if (!signedTransaction) return {};
  try {
    return { transaction: await verifier(environment, online).verifyAndDecodeTransaction(signedTransaction) };
  } catch (transactionError) {
    return { transactionError };
  }
}
