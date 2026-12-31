const express = require('express');
const { google } = require('googleapis');
const { logAppStoreEvent, readAppStoreNotification } = require('../lib/appStoreNotification');
const { resume } = require('../lib/failedRequests');
const { logGooglePlayEvent, readGooglePlayNotification, verifyPushToken } = require('../lib/googlePlayNotification');
const { acknowledgeGooglePurchase } = require('../lib/googlePurchase');
const log = require('../lib/log')('store');
const { storeNotificationLimiter } = require('../lib/rateLimits');
const { refundGooglePurchase, refundPro } = require('../lib/refundPurchase');
const StoreNotificationError = require('../lib/storeNotificationError');

const androidpublisher = google.androidpublisher('v3');
const route = express.Router();
/** Google refunds purchases of testers after three minutes, so it can't be much longer. */
const APP_HEAD_START = 60_000;
const PURCHASED = 1;
const CANCELLED = 2;
/** Of the whole order, not of a part of it. */
const FULL_REFUND = 1;

// The App Store and Google Play report purchases, refunds and more here, which is checked and logged. New purchases on Google
// Play are also acknowledged, and what was refunded is taken from the account that it is linked to. How to set them up is in
// docs/store-notifications.md. After any answer other than 2xx they send it again, except the sandbox of the App Store.
// main.js mounts this before its own parsers, so that nobody can make the server read more than a notification needs.
route.use(storeNotificationLimiter, express.json({ limit: '128kb' }), resume);

route.post('/app-store', async (req, res) => {
  const notification = await readAppStoreNotification(req.body?.signedPayload);
  const { notificationType, transaction, transactionError } = notification;
  if (notificationType === 'REFUND') {
    // Apple sends it again, so it doesn't get lost.
    if (!transaction) throw new StoreNotificationError(503, 'The transaction of a refund can’t be read right now.', transactionError);
    refundPro('app_store', transaction.originalTransactionId);
  }
  logAppStoreEvent(notification);
  res.sendStatus(204);
});

route.post('/google-play', async (req, res) => {
  await verifyPushToken(req.headers.authorization);
  const notification = readGooglePlayNotification(req.body);
  if (notification) {
    const { oneTimeProductNotification: product, voidedPurchaseNotification: voided, eventTimeMillis } = notification;
    if (product && product.notificationType !== CANCELLED) {
      // Released versions of the app acknowledge a purchase too, and show an error if the server was faster.
      if (Date.now() - eventTimeMillis < APP_HEAD_START) return res.sendStatus(425);
      await acknowledge(notification);
    }
    if (voided?.refundType === FULL_REFUND) await refund(notification);
    // Only once, when it is done.
    logGooglePlayEvent(notification);
  }
  res.sendStatus(204);
});

route.use((error, _req, res, next) => {
  if (!(error instanceof StoreNotificationError)) return next(error);
  // What was refused is only in the failure log, which counts equal ones together, because anyone can send that.
  if (error.status === 503) log.error('Store notification not handled', { error: error.message, cause: error.reason });
  res.status(error.status).send({ error: error.message });
});

async function refund({ packageName, voidedPurchaseNotification: voided }) {
  try {
    await refundGooglePurchase(androidpublisher, { ...voided, packageName });
  } catch (error) {
    throw new StoreNotificationError(503, 'A refund on Google Play can’t be handled right now.', error);
  }
}

/** Google announces a purchase again for a week if this throws, so nothing has to be stored here. */
async function acknowledge({ packageName, oneTimeProductNotification: { notificationType, sku, purchaseToken } }) {
  let purchase;
  try {
    purchase = await acknowledgeGooglePurchase(androidpublisher, { packageName, productId: sku, token: purchaseToken });
  } catch (error) {
    // The purchase no longer exists, for example because the account was deleted.
    if (error.status === 410) return;
    throw new StoreNotificationError(503, 'A purchase can’t be acknowledged at Google Play right now.', error);
  }
  if (notificationType === PURCHASED && Number(purchase.purchaseState) === 2) {
    throw new StoreNotificationError(503, 'Google Play still has a completed purchase as pending.');
  }
  // Released versions of the app are often faster. Without this line it would look as if nobody had done it.
  if (Number(purchase.acknowledgementState) === 1) {
    log.info('Purchase was already acknowledged on Google Play', { product: sku, app: packageName });
  }
}

module.exports = route;
