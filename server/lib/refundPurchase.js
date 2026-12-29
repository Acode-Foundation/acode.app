const Plugin = require('../entities/plugin');
const ProLinkRequest = require('../entities/proLinkRequest');
const Order = require('../entities/purchaseOrder');
const { REQUEST_OPTIONS, purchaseErrorReason } = require('./googlePurchase');
const log = require('./log')('store');
const { notifyRequester } = require('./proLink');
const { PAID_APP, isOrderRefunded } = require('./proStoreOrder');
const { googlePackages } = require('./sponsorPurchase');

module.exports = { refundPro, refundGooglePurchase, refundMissed };

/**
 * Takes Pro from the account that the purchase is linked to, unless it has another one.
 * @param {'app_store' | 'google_play'} store
 * @param {string} purchaseId as in `findProOrder`
 */
function refundPro(store, purchaseId) {
  const request = purchaseId && ProLinkRequest.refund(store, purchaseId);
  if (request?.lostPro) notifyRequester(request, 'removed', 'The purchase was refunded.');
}

/**
 * Does what a refund on Google Play means for the accounts here. Doing it again changes nothing.
 * @param {import('googleapis').androidpublisher_v3.Androidpublisher} androidpublisher
 * @param {{ packageName: string, orderId?: string, purchaseToken?: string }} refund
 */
async function refundGooglePurchase(androidpublisher, { packageName, orderId, purchaseToken: token }) {
  refundPro('google_play', orderId);
  if (!token) return;
  const [order] = await Order.for('internal').get([
    [Order.TOKEN, token],
    [Order.STATE, Order.STATE_PURCHASED],
  ]);
  const [plugin] = order ? await Plugin.get([Plugin.SKU], [Plugin.ID, order.plugin_id]) : [];
  if (!plugin) return;
  if (!(await isCancelled(androidpublisher, { packageName, productId: plugin.sku, token }))) return;
  await Order.update(
    [
      [Order.STATE, Order.STATE_CANCELED],
      [Order.AMOUNT, 0],
    ],
    [Order.ID, order.id],
  );
}

/** A refund in Play Console can let the person keep the plugin. */
async function isCancelled(androidpublisher, product) {
  try {
    const { data } = await androidpublisher.purchases.products.get(product, REQUEST_OPTIONS);
    return Number(data.purchaseState) === Order.STATE_CANCELED;
  } catch (error) {
    // The purchase no longer exists, for example because the Google account was deleted, and Google reported the refund.
    if (error.status === 410) return true;
    throw error;
  }
}

/**
 * Looks at all refunds of the last 30 days on Google Play, in case a notification was missed, and at the linked orders of the paid
 * app: Google only reports refunds of what is sold inside an app. The App Store sends its notifications again itself.
 * @param {import('googleapis').androidpublisher_v3.Androidpublisher} androidpublisher
 * @throws {Error} if one can't be handled
 */
async function refundMissed(androidpublisher) {
  const problems = [];
  let failed = 0;
  const attempt = async (handle) => {
    try {
      await handle();
    } catch (error) {
      failed += 1;
      log.error('Refund on Google Play not handled', { error: purchaseErrorReason(error) });
    }
  };

  for (const packageName of googlePackages) {
    try {
      let token;
      do {
        const { data } = await androidpublisher.purchases.voidedpurchases.list({ packageName, token });
        for (const refund of data.voidedPurchases ?? []) await attempt(() => refundGooglePurchase(androidpublisher, { ...refund, packageName }));
        token = data.tokenPagination?.nextPageToken;
      } while (token);
    } catch (error) {
      problems.push(`The refunds of ${packageName} can’t be listed.`);
      log.error('Refunds on Google Play not listed', { app: packageName, error: purchaseErrorReason(error) });
    }
  }
  for (const orderId of ProLinkRequest.approvedOrders(PAID_APP)) {
    await attempt(async () => {
      if (await isOrderRefunded(PAID_APP, orderId)) refundPro('google_play', orderId);
    });
  }

  if (failed) problems.push(`${failed} refunds on Google Play can’t be handled.`);
  if (problems.length) throw new Error(problems.join(' '));
}
