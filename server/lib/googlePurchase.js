const moment = require('moment');
const log = require('./log')('store');

/** Pub/Sub waits 10 seconds for the webhook, and announces the purchase again if Google didn't answer in time. */
const REQUEST_OPTIONS = { timeout: 4000, retryConfig: { noResponseRetries: 0 } };

function googlePurchaseAmount(rawAmount) {
  const amount = typeof rawAmount === 'number' || (typeof rawAmount === 'string' && rawAmount.trim()) ? Number(rawAmount) : NaN;
  if (amount < 0 || !Number.isSafeInteger(Math.round(amount * 100))) throw new Error('Purchase amount unavailable.');
  return amount;
}

// Only apply when a pending purchase becomes purchased. Completed records must
// keep their accounting date and amount on subsequent validations.
function googlePurchaseCompletion(order, price) {
  const amount = Number(order.amount);
  // Pending syncs may have zeroed the estimate; reports supply final proceeds later.
  // Write the amount with the state transition even if it was valid when read:
  // another pending sync could have zeroed it while Google validation was in flight.
  return {
    created_at: moment.utc().format('YYYY-MM-DD HH:mm:ss'),
    amount: Number.isFinite(amount) && amount > 0 ? amount : googlePurchaseAmount(price),
  };
}

/**
 * Looks up a purchase, and acknowledges it if nobody has, because Google Play refunds it after three days otherwise. This is the
 * only place on the server that does it: the webhook calls it when Google announces a purchase, and `acknowledgeSales` every day
 * for what was missed.
 * @param {import('googleapis').androidpublisher_v3.Androidpublisher} androidpublisher
 * @param {{ packageName: string, productId: string, token: string }} product
 * @returns {Promise<import('googleapis').androidpublisher_v3.Schema$ProductPurchase>} the purchase
 */
async function acknowledgeGooglePurchase(androidpublisher, { packageName, productId, token }) {
  const { products } = androidpublisher.purchases;
  const lookUp = async () => (await products.get({ packageName, productId, token }, REQUEST_OPTIONS)).data;
  const purchase = await lookUp();
  if (!canBeAcknowledged(purchase)) return purchase;
  try {
    await products.acknowledge({ packageName, productId, token, requestBody: {} }, REQUEST_OPTIONS);
  } catch (error) {
    // Google refuses it if the app or another server was faster.
    const current = await lookUp();
    if (canBeAcknowledged(current)) throw error;
    return current;
  }
  log.info('Purchase acknowledged on Google Play', { product: productId, app: packageName });
  return purchase;
}

/** Pending and cancelled ones can't be. */
function canBeAcknowledged({ purchaseState, acknowledgementState }) {
  return Number(purchaseState) === 0 && Number(acknowledgementState) !== 1;
}

/**
 * Whether Google Play says that it doesn't know what it was asked for. If the server can't sign in to Google, the status can be
 * 400 too, which says nothing about a purchase.
 * @param {any} error
 * @param {number[]} [statuses]
 */
function isUnknownToGooglePlay(error, statuses = [400, 404, 410]) {
  if (String(error.config?.url).startsWith('https://oauth2.googleapis.com/')) return false;
  return statuses.includes(Number(error.status ?? error.code));
}

/**
 * Whether Google Play answered that what it was asked for is wrong: a token, product or app that it doesn't know or doesn't show
 * this server. Not if Google or this server failed, which says nothing about a purchase: no answer, an error of Google, a quota
 * that is used up, or a sign-in of the server that didn't work.
 * @param {any} error
 */
function isRefusedByGooglePlay(error) {
  if (String(error.config?.url).startsWith('https://oauth2.googleapis.com/')) return false;
  const status = Number(error.status ?? error.code);
  if (!(status >= 400 && status < 500) || status === 429) return false;
  return !(Array.isArray(error.errors) && error.errors.some((item) => /quota|limitExceeded/i.test(item?.reason)));
}

/** Why a purchase failed, for the log. The messages of Google's client can contain the token of the purchase. */
function purchaseErrorReason(error) {
  return error.config ? `Google Play: ${error.code ?? error.name}` : error.message;
}

module.exports = {
  REQUEST_OPTIONS,
  googlePurchaseAmount,
  googlePurchaseCompletion,
  acknowledgeGooglePurchase,
  isUnknownToGooglePlay,
  isRefusedByGooglePlay,
  purchaseErrorReason,
};
