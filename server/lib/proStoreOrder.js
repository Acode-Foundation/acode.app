const { Environment, InAppOwnershipType, OrderLookupStatus } = require('@apple/app-store-server-library');
const { google } = require('googleapis');
const { STORES } = require('../../shared/proLink');
const { ProLinkError } = require('../entities/proLinkRequest');
const { askAppStore, tokenEnvironment, verifier } = require('./appleSponsorPurchase');
const { isUnknownToGooglePlay } = require('./googlePurchase');
const log = require('./log')('store');

const androidpublisher = google.androidpublisher('v3');

/** Pro in the app, in both stores. */
const PRO_PRODUCT_ID = 'acode_pro_new';
/** Pro in the app on Google Play before v1.7.0, December 2022. */
const ORIGINAL_PRO_PRODUCT_ID = 'acode_pro';
const FREE_APP = 'com.foxdebug.acodefree';
/** Buying this app is buying Pro. */
const PAID_APP = 'com.foxdebug.acode';
/** Someone waits for the answer, and the app sends its purchases again. */
const REQUEST_OPTIONS = { timeout: 15000, retryConfig: { noResponseRetries: 0 } };

module.exports = { PAID_APP, REQUEST_OPTIONS, findProOrder, findProPurchase, isOrderRefunded, isProProduct };

/**
 * @param {'app_store' | 'google_play'} store
 * @param {string} productId
 */
function isProProduct(store, productId) {
  return productId === PRO_PRODUCT_ID || (store === 'google_play' && productId === ORIGINAL_PRO_PRODUCT_ID);
}

/**
 * Asks the store about an order, so that a request is only accepted for Pro that was paid for and not refunded.
 * @param {'app_store' | 'google_play'} store
 * @param {string} orderId see `parseOrderId`
 * @returns {Promise<{ purchaseId: string, purchasedAt: string, packageName?: string }>} `purchaseId` is what the store calls the
 * purchase, which stays the same if it has several orders. Only Google Play has a `packageName`
 * @throws {ProLinkError} If the order can't be used, or the store can't be asked
 */
function findProOrder(store, orderId) {
  return ask(store, () => (store === 'app_store' ? findAppStoreOrder(orderId) : findGooglePlayOrder(orderId)));
}

/**
 * The same for a purchase that the app has. Its token proves who bought it, so nobody has to compare a receipt.
 * @param {'app_store' | 'google_play'} store
 * @param {object} purchase
 * @param {string} purchase.token on the App Store, the transaction that Apple signed
 * @param {string} [purchase.packageName] only for Google Play
 * @param {string} [purchase.productId] only for Google Play, which sold Pro as two products
 * @param {boolean} [purchase.allowSandbox] In the sandbox of the App Store, every tester of the app gets Pro for free
 * @returns {Promise<{ purchaseId: string, purchasedAt: string, packageName?: string }>} as from `findProOrder`
 * @throws {ProLinkError}
 */
function findProPurchase(store, { token, packageName, productId, allowSandbox = false }) {
  return ask(store, () =>
    store === 'app_store' ? findAppStorePurchase(token, allowSandbox) : findGooglePlayPurchase(packageName, productId, token),
  );
}

async function ask(store, find) {
  try {
    return await find();
  } catch (error) {
    if (error instanceof ProLinkError) throw error;
    // Never accept an order that wasn't checked. The error has no order id in it, which must not get into the log.
    const reason = error.code ?? error.httpStatusCode ?? error.status ?? error.name;
    log.error('Pro not looked up in its store', { store, error: `${reason} ${error.errorMessage ?? ''}`.trim() });
    throw new ProLinkError(503, `We can’t check orders with ${STORES[store].label} right now. Please try again later.`);
  }
}

async function findAppStoreOrder(orderId) {
  // Apple has no order ids in its sandbox.
  const { status, signedTransactions = [] } = await askAppStore(Environment.PRODUCTION, (client) => client.lookUpOrderId(orderId));
  if (status !== OrderLookupStatus.VALID) throw notFound('app_store');
  const transactions = await Promise.all(signedTransactions.map((token) => verifier(Environment.PRODUCTION).verifyAndDecodeTransaction(token)));
  return readTransaction(transactions.find(({ productId }) => productId === PRO_PRODUCT_ID));
}

async function findAppStorePurchase(token, allowSandbox) {
  const environment = tokenEnvironment(token);
  if (environment !== Environment.PRODUCTION && !allowSandbox) throw new ProLinkError(400, 'Test purchases can’t be linked.');
  let signed;
  try {
    // Whether Apple's certificate is still valid today is only checked for Apple's own answer below, which is what counts. An
    // older purchase can be signed with one that has expired since.
    signed = await verifier(environment, false).verifyAndDecodeTransaction(token);
  } catch {
    throw new ProLinkError(400, 'This purchase isn’t signed by the App Store.');
  }
  if (signed.productId !== PRO_PRODUCT_ID) throw notPro();
  // What was signed stays the same after a refund.
  const { signedTransactionInfo } = await askAppStore(environment, (client) => client.getTransactionInfo(signed.transactionId));
  return readTransaction(await verifier(environment).verifyAndDecodeTransaction(signedTransactionInfo));
}

function readTransaction(purchase) {
  if (purchase?.productId !== PRO_PRODUCT_ID) throw notPro();
  if (purchase.inAppOwnershipType === InAppOwnershipType.FAMILY_SHARED) {
    throw new ProLinkError(400, 'This purchase is shared by your family. Only the person who bought it can link it.');
  }
  if (purchase.revocationDate != null) throw refunded();
  return { purchaseId: purchase.originalTransactionId || purchase.transactionId, purchasedAt: new Date(purchase.purchaseDate).toISOString() };
}

async function findGooglePlayOrder(orderId) {
  for (const packageName of [FREE_APP, PAID_APP]) {
    const order = await getGooglePlayOrder(packageName, orderId);
    if (order) return readGooglePlayOrder(packageName, orderId, order);
  }
  throw notFound('google_play');
}

async function findGooglePlayPurchase(packageName, productId, token) {
  let purchase;
  try {
    ({ data: purchase } = await androidpublisher.purchases.products.get({ packageName, productId, token }, REQUEST_OPTIONS));
  } catch (error) {
    // The token is made up, of another product, or of an account that was deleted.
    if (isUnknownToGooglePlay(error)) throw notPro();
    throw error;
  }
  if (Number(purchase.purchaseState) === 2) throw pending();
  if (Number(purchase.purchaseState) !== 0) throw refunded();
  if (!purchase.orderId) throw new ProLinkError(400, 'Google Play has no order for this purchase, such as with a promo code.');
  const order = await getGooglePlayOrder(packageName, purchase.orderId);
  // These are years old, and Google Play has just confirmed that the purchase is paid.
  if (!order && productId === ORIGINAL_PRO_PRODUCT_ID) {
    return { purchaseId: purchase.orderId, purchasedAt: new Date(Number(purchase.purchaseTimeMillis)).toISOString(), packageName };
  }
  // Google Play has just confirmed the purchase, so this can't be the answer for good.
  if (!order) throw Object.assign(new Error('The order of a purchase is missing'), { code: 'ORDER_MISSING' });
  return readGooglePlayOrder(packageName, purchase.orderId, order);
}

function readGooglePlayOrder(packageName, orderId, order) {
  const isPro = order.lineItems?.some(
    ({ productId, paidAppDetails }) => isProProduct('google_play', productId) || (packageName === PAID_APP && Boolean(paidAppDetails)),
  );
  if (!isPro) throw notPro();
  if (order.state === 'PENDING') throw pending();
  if (['CANCELED', 'PENDING_REFUND', 'REFUNDED'].includes(order.state)) throw refunded();
  if (!['PROCESSED', 'PARTIALLY_REFUNDED'].includes(order.state)) throw new Error(`Unknown order state ${order.state}`);
  return { purchaseId: order.orderId || orderId, purchasedAt: new Date(order.createTime).toISOString(), packageName };
}

/** Whether an order on Google Play was refunded completely. False if Google Play doesn't know it any more. */
async function isOrderRefunded(packageName, orderId) {
  const order = await getGooglePlayOrder(packageName, orderId);
  return ['CANCELED', 'REFUNDED'].includes(order?.state);
}

/** @returns {Promise<import('googleapis').androidpublisher_v3.Schema$Order | null>} null if the app has no such order */
async function getGooglePlayOrder(packageName, orderId) {
  try {
    const { data } = await androidpublisher.orders.get({ packageName, orderId }, REQUEST_OPTIONS);
    return data;
  } catch (error) {
    if (!isUnknownToGooglePlay(error, [400, 404])) throw error;
    // An order of another app can be an invalid request, but so can something that has to be fixed here.
    if (isUnknownToGooglePlay(error, [400])) log.warn('Google Play refused to look up a Pro order as invalid', { app: packageName });
    return null;
  }
}

function notFound(store) {
  return new ProLinkError(400, `${STORES[store].label} has no such order for Acode. Check the order ID on your receipt.`);
}

function notPro() {
  return new ProLinkError(400, 'This order is for something else, not for Acode Pro.');
}

function pending() {
  return new ProLinkError(409, 'Google Play is still processing this order. Try again once it is paid.');
}

function refunded() {
  return new ProLinkError(400, 'This order was cancelled or refunded, so it can’t be linked.');
}
