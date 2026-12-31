const Entity = require('../entities/entity');
const Plugin = require('../entities/plugin');
const Order = require('../entities/purchaseOrder');
const User = require('../entities/user');
const AppConfig = require('../entities/appConfig');
const getRazorpay = require('./razorpay');
const { getSubunitDigits } = require('./currencyMap');
const notifyPurchase = require('./notifyPurchase');
const activateSponsor = require('./activateSponsor');
const log = require('./log')('payment');

/**
 * Ensure a purchase_order record exists with STATE_PURCHASED for a paid Razorpay order.
 * Fetches the Razorpay order for server-authoritative notes instead of relying on payment.notes.
 * Webhooks and the order check can call it at the same time: only the call that saves the purchase sends the email.
 */
async function ensurePurchaseOwnership(orderId, paymentId) {
  const [existingOrder] = await Order.get([Order.ORDER_ID, orderId]);
  if (existingOrder) {
    if (Number(existingOrder.state) === Order.STATE_CANCELED) {
      log.warn('Payment of a cancelled purchase ignored', { purchase: existingOrder.id });
      return;
    }

    const updateCols = [];
    if (Number(existingOrder.state) !== Order.STATE_PURCHASED) {
      updateCols.push([Order.STATE, Order.STATE_PURCHASED]);
    }
    if (paymentId && !existingOrder.token) {
      updateCols.push([Order.TOKEN, paymentId]);
    }
    if (updateCols.length) {
      await Order.update(updateCols, [Order.ORDER_ID, orderId]);
    }
    return;
  }

  const rzpOrder = await getRazorpay().orders.fetch(orderId);
  const notes = rzpOrder.notes || {};
  const userId = notes.userId ? String(notes.userId) : null;
  const pluginId = notes.pluginId ? String(notes.pluginId) : null;
  const type = notes.type;

  if (type === 'acode_pro' && userId) {
    const expectedPrice = Number(await AppConfig.getValue('acode_pro_price'));
    const orderInrPrice = Number(notes.original_amount_inr);
    if (orderInrPrice && orderInrPrice !== expectedPrice) {
      log.warn('Acode Pro bought at an earlier price', { paid: orderInrPrice, price: expectedPrice, user: userId });
    }

    // Also if the account has Pro from a store: without its payment, this purchase couldn't be refunded, and a refund in the
    // store would take Pro away. The first payment stays.
    const [activated] = await Entity.execSql(
      `UPDATE user SET acode_pro = 1, pro_purchase_token = ?, pro_purchased_at = ?
       WHERE id = ? AND pro_purchase_token IS NULL AND (acode_pro IS NOT 1 OR ? IS NOT NULL) RETURNING id`,
      [paymentId ?? null, new Date().toISOString(), userId, paymentId ?? null],
      User,
    );
    if (activated) {
      log.info('Acode Pro activated', { user: userId });
      if (paymentId) notifyPurchase(paymentId).catch((err) => log.error('Acode Pro purchase email not sent', { error: err, user: userId }));
    }
    return;
  }

  if (type === 'sponsor') {
    await activateSponsor(orderId, paymentId, userId);
    return;
  }

  if (pluginId && userId) {
    const [plugin] = await Plugin.get([Plugin.ID, pluginId]);
    if (!plugin) {
      log.error('Paid plugin does not exist', { plugin: pluginId, user: userId });
      return;
    }

    const orderInrPrice = Number(notes.original_amount_inr ?? plugin.price);
    if (orderInrPrice !== plugin.price) {
      log.warn('Plugin bought at an earlier price', { paid: orderInrPrice, price: plugin.price, plugin: pluginId, user: userId });
    }

    // order.paid webhooks may not include a payment_id — resolve one from the order's payments.
    let resolvedPaymentId = paymentId ?? null;
    let lookupError;
    if (!resolvedPaymentId) {
      try {
        const payments = await getRazorpay().orders.fetchPayments(orderId);
        const captured = payments.items?.find((p) => p.status === 'captured');
        if (captured) resolvedPaymentId = captured.id;
      } catch (err) {
        lookupError = err.error?.description || err.message;
      }
    }

    if (!resolvedPaymentId) {
      log.error('Plugin purchase not saved, its payment was not found', { error: lookupError, plugin: pluginId, user: userId });
      return;
    }

    const subunitDigits = getSubunitDigits(rzpOrder.currency) ?? 2;
    const paidAmount = rzpOrder.amount / 10 ** subunitDigits;

    // Re-check for a race: another webhook may have inserted a row for this order_id
    // while we were resolving the payment.  Defend with a double-checked insert.
    const [raceRow] = await Order.get([Order.ORDER_ID, orderId]);
    if (raceRow) {
      if (Number(raceRow.state) !== Order.STATE_CANCELED) {
        await Order.update(
          [
            [Order.AMOUNT, paidAmount],
            [Order.CURRENCY, rzpOrder.currency],
            [Order.STATE, Order.STATE_PURCHASED],
            [Order.TOKEN, resolvedPaymentId],
          ],
          [Order.ORDER_ID, orderId],
        );
      }
    } else {
      const [inserted] = await Entity.execSql(
        `INSERT OR IGNORE INTO purchase_order (plugin_id, token, order_id, package, amount, currency, state, user_id, provider)
         VALUES (?, ?, ?, 'web', ?, ?, ?, ?, ?) RETURNING id`,
        [pluginId, resolvedPaymentId, orderId, paidAmount, rzpOrder.currency, Order.STATE_PURCHASED, userId, Order.PROVIDER_RAZORPAY],
        Order,
      );

      await Order.update(
        [
          [Order.AMOUNT, paidAmount],
          [Order.CURRENCY, rzpOrder.currency],
          [Order.STATE, Order.STATE_PURCHASED],
          [Order.TOKEN, resolvedPaymentId],
        ],
        [
          [Order.ORDER_ID, orderId],
          [Order.STATE, Order.STATE_CANCELED, '<>'],
        ],
      );

      if (inserted)
        notifyPurchase(resolvedPaymentId).catch((err) => log.error('Purchase email not sent', { error: err, plugin: pluginId, user: userId }));
    }

    log.info('Plugin purchase processed', { plugin: pluginId, user: userId });
  }
}

module.exports = ensurePurchaseOwnership;
