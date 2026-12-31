const Order = require('../entities/purchaseOrder');
const checkGooglePurchaseAccounting = require('./checkGooglePurchaseAccounting');
const { googlePurchaseAmount, googlePurchaseCompletion } = require('./googlePurchase');

async function saveGooglePurchase(columns, purchase, pluginId, existing) {
  const amountColumn = columns.find(([column]) => column === Order.AMOUNT);
  const orderId = typeof purchase.orderId === 'string' ? purchase.orderId.trim() : '';
  if (orderId) columns.push([Order.ORDER_ID, orderId]);

  // Token rotation must not depend on the plugin's current sale price.
  if (!existing && orderId) [existing] = await Order.for('internal').get([Order.ORDER_ID, orderId]);
  if (!existing) {
    // Use the database registration timestamp. Backdating a late restore would
    // put it in a closed month that the monthly earnings job never revisits.
    const amount = googlePurchaseAmount(amountColumn?.[1]);
    amountColumn[1] = amount;
    try {
      await Order.insert(...columns);
      return;
    } catch (error) {
      if (error.code !== 'SQLITE_CONSTRAINT_UNIQUE') throw error;
      if (!orderId) throw new Error('Purchase is already registered. Please try again or contact Acode support.');
    }
    // A validated token may be registered twice or rotate for the same Google order.
    // Keep the existing accounting record; never let a shared SKU unlock another plugin.
    [existing] = await Order.for('internal').get([Order.ORDER_ID, orderId]);
  }
  if (
    !existing ||
    (existing.provider ?? Order.PROVIDER_GOOGLE_PLAY) !== Order.PROVIDER_GOOGLE_PLAY ||
    String(existing.plugin_id) !== String(pluginId) ||
    Number(existing.state) === Order.STATE_CANCELED
  ) {
    throw new Error('Purchase not active for this plugin.');
  }

  const token = columns.find(([column]) => column === Order.TOKEN)?.[1];
  const userId = columns.find(([column]) => column === Order.USER_ID)?.[1];
  const updates = [];
  const completing = Number(existing.state) === Order.STATE_PENDING && Number(purchase.purchaseState) === Order.STATE_PURCHASED;
  if (completing) {
    // Resolve the amount first so a hold is only placed for an order that can complete.
    const completion = googlePurchaseCompletion(existing, amountColumn?.[1]);
    // An ambiguous legacy month holds the developer's earnings, not the buyer's purchase.
    // Google's order ID is saved below; give the hold the ID the completed purchase will have.
    await checkGooglePurchaseAccounting({ ...existing, order_id: existing.order_id || orderId || null });
    updates.push([Order.STATE, Order.STATE_PURCHASED], ...Object.entries(completion));
    if (orderId && !existing.order_id) updates.push([Order.ORDER_ID, orderId]);
  }
  // A replacement token must not transfer an existing entitlement to another account.
  if (existing.user_id == null || String(existing.user_id) === String(userId)) {
    if (token && token !== existing.token) updates.push([Order.TOKEN, token]);
    if (existing.user_id == null && userId != null) updates.push([Order.USER_ID, userId]);
    // Without its id, the same order would be saved a second time if Google gives it a new token.
    if (orderId && !existing.order_id && !completing) {
      const [other] = await Order.for('internal').get([Order.ID], [Order.ORDER_ID, orderId]);
      if (!other) updates.push([Order.ORDER_ID, orderId]);
    }
  }
  if (updates.length) {
    try {
      await Order.update(updates, [
        [Order.ID, existing.id],
        [Order.USER_ID, existing.user_id ?? null],
        [Order.TOKEN, existing.token],
        [Order.STATE, existing.state],
      ]);
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new Error('Purchase is already registered. Please try again or contact Acode support.');
      }
      throw error;
    }
    if (completing) {
      const [saved] = await Order.for('internal').get([Order.STATE], [Order.ID, existing.id]);
      if (Number(saved?.state) !== Order.STATE_PURCHASED) throw new Error('Purchase not active.');
    }
  }
}

module.exports = saveGooglePurchase;
