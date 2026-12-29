const { google } = require('googleapis');
const Plugin = require('../entities/plugin');
const ProLinkRequest = require('../entities/proLinkRequest');
const Order = require('../entities/purchaseOrder');
const User = require('../entities/user');
const { isUnknownToGooglePlay } = require('./googlePurchase');
const log = require('./log')('store');
const { REQUEST_OPTIONS, findProPurchase, isProProduct } = require('./proStoreOrder');
const saveGooglePurchase = require('./saveGooglePurchase');
const { googlePackages } = require('./sponsorPurchase');

const androidpublisher = google.androidpublisher('v3');
const CANCELLED = { status: 'refused', message: 'This purchase was cancelled or refunded.' };
const UNKNOWN_PLUGIN = 'We don’t know which plugin this purchase is for. Install the plugin to link it.';
const TAKEN = { status: 'taken', message: 'This purchase is already linked to another Acode account.' };

module.exports = linkPurchase;

/**
 * Links a purchase that the app has to an account. Whoever has its token has bought it, or uses the device of who did, so the
 * first account keeps it. Linking it again changes nothing.
 * @param {{ id: number, isAdmin?: boolean }} user
 * @param {{ store: 'app_store' | 'google_play', package?: string, productId: string, token: string }} purchase
 * @returns {Promise<{ status: 'linked' | 'taken' | 'pending' | 'refused' | 'unavailable', message?: string }>} The app should
 * send it again later if it is `pending` or `unavailable`
 */
async function linkPurchase(user, purchase) {
  const { store, package: packageName, productId, token } = purchase;
  const isGoogle = store === 'google_play';
  if ((!isGoogle && store !== 'app_store') || ![productId, token].every(isText) || (isGoogle && !googlePackages.includes(packageName))) {
    return refused('This purchase can’t be read.');
  }
  try {
    if (isProProduct(store, productId)) return await linkPro(user, purchase);
    if (isGoogle) return await linkPlugin(user, purchase);
    return refused('Only Acode Pro can be linked from the App Store.');
  } catch (error) {
    if (error instanceof ProLinkRequest.ProLinkError) {
      const status = { 409: 'pending', 503: 'unavailable' }[error.status] ?? 'refused';
      return { status, message: error.message };
    }
    // Never the message, which can contain the token.
    log.error('Purchase not linked', { product: productId, error: String(error.code ?? error.status ?? error.name) });
    return { status: 'unavailable', message: 'We can’t link this purchase right now. Please try again later.' };
  }
}

async function linkPro(user, { store, package: packageName, productId, token }) {
  const purchase = await findProPurchase(store, { token, packageName, productId, allowSandbox: user.isAdmin });
  const result = ProLinkRequest.link({ userId: user.id, store, ...purchase });
  if (result === 'taken') return TAKEN;
  if (result === 'reserved') {
    return { status: 'pending', message: 'Another Acode account has asked for this purchase on our website. We review that first.' };
  }
  if (result === 'removed') return refused('This purchase was removed from your account. Please write to contact@acode.app.');
  return { status: 'linked' };
}

async function linkPlugin(user, { package: packageName, productId, token }) {
  let [order] = await Order.for('internal').get([Order.TOKEN, token]);
  const problem = problemWith(order, user);
  if (problem) return problem;
  // Older plugins can share a product, so only an order says which one it was.
  let plugins = await Plugin.get([Plugin.ID, Plugin.PRICE], order ? [Plugin.ID, order.plugin_id] : [Plugin.SKU, productId]);
  if (!plugins.length) return refused(UNKNOWN_PLUGIN);

  let purchase;
  try {
    ({ data: purchase } = await androidpublisher.purchases.products.get({ packageName, productId, token }, REQUEST_OPTIONS));
  } catch (error) {
    if (isUnknownToGooglePlay(error)) return refused('Google Play has no such purchase.');
    throw error;
  }
  const state = Number(purchase.purchaseState);
  if (state === Order.STATE_PENDING) return { status: 'pending', message: 'Google Play is still processing this payment.' };
  if (state !== Order.STATE_PURCHASED) return CANCELLED;
  if (!order && purchase.orderId) {
    // The order can have been saved with another token.
    [order] = await Order.for('internal').get([Order.ORDER_ID, purchase.orderId]);
    const problem = problemWith(order, user);
    if (problem) return problem;
    if (order) {
      plugins = plugins.filter(({ id }) => String(id) === String(order.plugin_id));
      if (!plugins.length) return refused('This purchase is for another plugin.');
    }
  }
  if (plugins.length !== 1) return refused(UNKNOWN_PLUGIN);
  const [plugin] = plugins;

  await saveGooglePurchase(
    [
      [Order.PLUGIN_ID, plugin.id],
      [Order.TOKEN, token],
      [Order.PACKAGE, packageName],
      [Order.AMOUNT, plugin.price ?? 0],
      [Order.STATE, state],
      [Order.PROVIDER, Order.PROVIDER_GOOGLE_PLAY],
      [Order.USER_ID, user.id],
    ],
    purchase,
    plugin.id,
    order,
  );
  // It can have been deleted while Google Play was asked. Deleting it from now on releases its purchases itself.
  const [account] = await User.get([User.ROLE], [User.ID, user.id]);
  if (!account || account.role === User.ROLE_DELETED) {
    User.releasePlugins(user.id);
    return refused('Please sign in again.');
  }
  // Another request can have changed the order meanwhile, which `saveGooglePurchase` respects.
  const byToken = [Order.TOKEN, token];
  const saved = await Order.for('internal').get([Order.USER_ID], purchase.orderId ? [byToken, 'OR', [Order.ORDER_ID, purchase.orderId]] : [byToken]);
  if (saved.some((row) => Number(row.user_id) === Number(user.id))) return { status: 'linked' };
  if (saved.some((row) => isOfAnother(row, user))) return TAKEN;
  throw Object.assign(new Error('The order changed meanwhile'), { code: 'ORDER_CHANGED' });
}

/** Why a stored order can't be linked to this account, if so. */
function problemWith(order, user) {
  if (order && isOfAnother(order, user)) return TAKEN;
  if (Number(order?.state) === Order.STATE_CANCELED) return CANCELLED;
}

function isOfAnother(order, user) {
  return order.user_id != null && Number(order.user_id) !== Number(user.id);
}

function isText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 32768;
}

function refused(message) {
  return { status: 'refused', message };
}
