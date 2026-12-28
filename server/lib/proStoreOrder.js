const { Environment, OrderLookupStatus } = require('@apple/app-store-server-library');
const { google } = require('googleapis');
const { STORES } = require('../../shared/proLink');
const { ProLinkError } = require('../entities/proLinkRequest');
const { askAppStore, verifier } = require('./appleSponsorPurchase');

const androidpublisher = google.androidpublisher('v3');

/** Pro in the app, in both stores. */
const PRO_PRODUCT_ID = 'acode_pro_new';
const FREE_APP = 'com.foxdebug.acodefree';
/** Buying this app is buying Pro. */
const PAID_APP = 'com.foxdebug.acode';
const TIMEOUT = 15000;

module.exports = { findProOrder };

/**
 * Asks the store about an order, so that a request is only accepted for Pro that was paid for and not refunded.
 * @param {'app_store' | 'google_play'} store
 * @param {string} orderId see `parseOrderId`
 * @returns {Promise<{ purchaseId: string, purchasedAt: string }>} `purchaseId` is what the store calls the purchase, which
 * stays the same if it has several orders
 * @throws {ProLinkError} If the order can't be used, or the store can't be asked
 */
async function findProOrder(store, orderId) {
  try {
    return await (store === 'app_store' ? findAppStoreOrder(orderId) : findGooglePlayOrder(orderId));
  } catch (error) {
    if (error instanceof ProLinkError) throw error;
    // Never accept an order that wasn't checked. The error has no order id in it, which must not get into the log.
    const reason = error.code ?? error.httpStatusCode ?? error.status ?? error.name;
    console.error(`Failed to look up a Pro order in ${STORES[store].label}: ${reason} ${error.errorMessage ?? ''}`.trim());
    throw new ProLinkError(503, `We can’t check orders with ${STORES[store].label} right now. Please try again later.`);
  }
}

async function findAppStoreOrder(orderId) {
  // Apple has no order ids in its sandbox.
  const { status, signedTransactions = [] } = await askAppStore(Environment.PRODUCTION, (client) => client.lookUpOrderId(orderId));
  if (status !== OrderLookupStatus.VALID) throw notFound('app_store');
  const transactions = await Promise.all(signedTransactions.map((token) => verifier(Environment.PRODUCTION).verifyAndDecodeTransaction(token)));
  const purchase = transactions.find(({ productId }) => productId === PRO_PRODUCT_ID);
  if (!purchase) throw notPro();
  if (purchase.revocationDate != null) throw refunded();
  return { purchaseId: purchase.originalTransactionId || purchase.transactionId, purchasedAt: new Date(purchase.purchaseDate).toISOString() };
}

async function findGooglePlayOrder(orderId) {
  for (const packageName of [FREE_APP, PAID_APP]) {
    const order = await getGooglePlayOrder(packageName, orderId);
    if (!order) continue;
    const isPro = order.lineItems?.some(({ productId, paidAppDetails }) =>
      packageName === PAID_APP ? Boolean(paidAppDetails) || productId === PRO_PRODUCT_ID : productId === PRO_PRODUCT_ID,
    );
    if (!isPro) throw notPro();
    if (order.state === 'PENDING') throw new ProLinkError(409, 'Google Play is still processing this order. Try again once it is paid.');
    if (['CANCELED', 'PENDING_REFUND', 'REFUNDED'].includes(order.state)) throw refunded();
    if (!['PROCESSED', 'PARTIALLY_REFUNDED'].includes(order.state)) throw new Error(`Unknown order state ${order.state}`);
    return { purchaseId: order.orderId || orderId, purchasedAt: new Date(order.createTime).toISOString() };
  }
  throw notFound('google_play');
}

/** @returns {Promise<import('googleapis').androidpublisher_v3.Schema$Order | null>} null if the app has no such order */
async function getGooglePlayOrder(packageName, orderId) {
  try {
    const { data } = await androidpublisher.orders.get({ packageName, orderId }, { timeout: TIMEOUT });
    return data;
  } catch (error) {
    const status = Number(error.status ?? error.code);
    // An order of another app can be an invalid request, but so can something that has to be fixed here.
    if (status === 400) console.warn(`Google Play refused to look up a Pro order of ${packageName} as invalid`);
    if (status === 400 || status === 404) return null;
    throw error;
  }
}

function notFound(store) {
  return new ProLinkError(400, `${STORES[store].label} has no such order for Acode. Check the order ID on your receipt.`);
}

function notPro() {
  return new ProLinkError(400, 'This order is for something else, not for Acode Pro.');
}

function refunded() {
  return new ProLinkError(400, 'This order was cancelled or refunded, so it can’t be linked.');
}
