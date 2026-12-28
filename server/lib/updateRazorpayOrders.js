const moment = require('moment');
const Entity = require('../entities/entity');
const RazorpayOrder = require('../entities/razorpayOrder');
const Order = require('../entities/purchaseOrder');
const User = require('../entities/user');
const Sponsor = require('../entities/sponsor');
const getRazorpay = require('./razorpay');
const ensurePurchaseOwnership = require('./ensurePurchaseOwnership');
const notifyRefund = require('./notifyRefund');
const log = require('./log')('payment');

/**
 * Both checks leave an order as it is after an error, and the next run tries again. Never cancel it then: Razorpay also
 * answers 400 `BAD_REQUEST_ERROR` for wrong API keys, keys of the other mode and too many requests, so the order can be
 * paid.
 */
async function syncPendingOrders(counts) {
  const fifteenMinAgo = moment().subtract(15, 'minutes').format('YYYY-MM-DD HH:mm:ss');

  const pendingOrders = await RazorpayOrder.for('internal').get('*', [
    [RazorpayOrder.STATUS, [RazorpayOrder.STATUS_CREATED, RazorpayOrder.STATUS_PENDING], 'IN'],
    'AND',
    [RazorpayOrder.CREATED_AT, fifteenMinAgo, '<'],
  ]);

  for (const order of pendingOrders) {
    let paid = false;
    try {
      const rzpOrder = await getRazorpay().orders.fetch(order.razorpay_order_id);

      if (rzpOrder.status === RazorpayOrder.STATUS_PAID) {
        paid = true;
        const payments = await getRazorpay().orders.fetchPayments(order.razorpay_order_id);
        // The order stays 'paid' at Razorpay after a refund, only its payment changes.
        const payment = payments.items?.find((p) => p.status === 'captured') ?? payments.items?.find((p) => p.status === 'refunded');
        if (!payment) throw new Error('The order is paid, but no payment of it was found');
        // Webhooks can record a refund at any time meanwhile, and a new checkout can use the row for another order.
        const refundStates = [RazorpayOrder.STATUS_REFUNDING, RazorpayOrder.STATUS_REFUNDED];
        const thisOrder = [RazorpayOrder.RAZORPAY_ORDER_ID, order.razorpay_order_id];
        const unlessRefunded = [thisOrder, [RazorpayOrder.STATUS, refundStates, 'NOT IN']];

        // Not 'paid' until the purchase is saved, so that the next run tries again if that fails. The purchase email
        // finds the order by its payment, so that is stored first.
        await RazorpayOrder.update(
          [
            [RazorpayOrder.STATUS, payment.status === 'refunded' ? RazorpayOrder.STATUS_REFUNDING : RazorpayOrder.STATUS_PENDING],
            [RazorpayOrder.RAZORPAY_PAYMENT_ID, payment.id],
          ],
          unlessRefunded,
        );
        const [current] = await RazorpayOrder.get([RazorpayOrder.STATUS], thisOrder);
        // syncRefundsOnPaidOrders does the rest.
        if (refundStates.includes(current?.status)) continue;

        await ensurePurchaseOwnership(order.razorpay_order_id, payment.id);
        await RazorpayOrder.update([[RazorpayOrder.STATUS, RazorpayOrder.STATUS_PAID]], unlessRefunded);
        const [saved] = await RazorpayOrder.get([RazorpayOrder.STATUS], thisOrder);
        // The webhook may have come before there was a purchase to cancel.
        if (saved?.status === RazorpayOrder.STATUS_REFUNDED) await cancelPurchase(order.product_type, payment.id);
        counts.paid += 1;
      } else {
        // rzpOrder is 'attempted' or still 'created' — check individual payment statuses.
        // Prioritise in-progress payments: a retry after a failed first attempt
        // creates a second payment while the first remains 'failed' in items[].
        const payments = await getRazorpay().orders.fetchPayments(order.razorpay_order_id);
        const inProgress = payments.items?.find((p) => p.status === 'authorized' || p.status === 'created');
        if (inProgress) {
          if (order.status !== RazorpayOrder.STATUS_PENDING) {
            await RazorpayOrder.update(
              [
                [RazorpayOrder.STATUS, RazorpayOrder.STATUS_PENDING],
                [RazorpayOrder.RAZORPAY_PAYMENT_ID, inProgress.id],
              ],
              [RazorpayOrder.ID, order.id],
            );
            counts.pending += 1;
          }
        } else {
          const failedPayment = payments.items?.find((p) => p.status === 'failed');
          if (failedPayment) {
            await RazorpayOrder.update(
              [
                [RazorpayOrder.STATUS, RazorpayOrder.STATUS_FAILED],
                [RazorpayOrder.RAZORPAY_PAYMENT_ID, failedPayment.id],
              ],
              [RazorpayOrder.ID, order.id],
            );
            counts.unpaid += 1;
          }
        }
      }
    } catch (error) {
      const errDesc = error?.error?.description || error?.message || String(error);
      counts.errors += 1;
      if (paid) log.error('Purchase of a paid Razorpay order not saved', { error: errDesc, order: order.id });
      else log.warn('Open Razorpay order not checked', { error: errDesc, order: order.id });
    }
  }
}

async function syncRefundsOnPaidOrders(counts) {
  const ninetyDaysAgo = moment().subtract(90, 'days').format('YYYY-MM-DD HH:mm:ss');

  // Also refunded ones with an active purchase: a webhook can record the refund before the purchase is saved, and
  // cancelling it afterwards can fail.
  const ordersToCheck = await Entity.execSql(
    `SELECT * FROM razorpay_order ro
     WHERE razorpay_payment_id IS NOT NULL AND created_at > ? AND (
       status IN (?, ?)
       OR (status = ? AND (
         EXISTS (SELECT 1 FROM purchase_order WHERE token = ro.razorpay_payment_id AND state <> ?)
         OR EXISTS (SELECT 1 FROM user WHERE id = ro.user_id AND pro_purchase_token = ro.razorpay_payment_id AND acode_pro = 1)
         OR EXISTS (SELECT 1 FROM sponsor WHERE token = ro.razorpay_payment_id AND status <> ?)
       ))
     )`,
    [
      ninetyDaysAgo,
      RazorpayOrder.STATUS_PAID,
      RazorpayOrder.STATUS_REFUNDING,
      RazorpayOrder.STATUS_REFUNDED,
      Order.STATE_CANCELED,
      Sponsor.STATE_CANCELED,
    ],
    RazorpayOrder,
  );

  for (const order of ordersToCheck) {
    let refunded = false;
    try {
      const payment = await getRazorpay().payments.fetch(order.razorpay_payment_id);

      if (payment.status === 'refunded') {
        refunded = true;
        // Not 'refunded' until the purchase is cancelled, so that the next run tries again if that fails. Not 'paid'
        // either, because opening the checkout again activates a paid order.
        await RazorpayOrder.update(
          [[RazorpayOrder.STATUS, RazorpayOrder.STATUS_REFUNDING]],
          [
            [RazorpayOrder.ID, order.id],
            [RazorpayOrder.STATUS, RazorpayOrder.STATUS_REFUNDED, '<>'],
          ],
        );

        await cancelPurchase(order.product_type, order.razorpay_payment_id);

        // A webhook may have recorded the refund since the orders were selected, and sent the email.
        const [marked] = await Entity.execSql(
          'UPDATE razorpay_order SET status = ? WHERE id = ? AND status <> ? RETURNING id',
          [RazorpayOrder.STATUS_REFUNDED, order.id, RazorpayOrder.STATUS_REFUNDED],
          RazorpayOrder,
        );
        counts.refunded += 1;
        if (marked) notifyRefund(order.razorpay_payment_id).catch((err) => log.error('Refund email not sent', { error: err, order: order.id }));
      }
    } catch (error) {
      const errDesc = error?.error?.description || error?.message || String(error);
      counts.errors += 1;
      if (refunded) log.error('Refunded purchase not cancelled', { error: errDesc, order: order.id });
      else log.warn('Razorpay order not checked for a refund', { error: errDesc, order: order.id });
    }
  }
}

/** Does nothing if it is already cancelled. */
async function cancelPurchase(productType, paymentId) {
  if (productType === RazorpayOrder.PRODUCT_SPONSOR) {
    await Sponsor.update([[Sponsor.STATUS, Sponsor.STATE_CANCELED]], [Sponsor.TOKEN, paymentId]);
    return;
  }

  await Order.update(
    [
      [Order.STATE, Order.STATE_CANCELED],
      [Order.AMOUNT, 0],
    ],
    [Order.TOKEN, paymentId],
  );
  await User.update(
    [
      [User.ACODE_PRO, 0],
      [User.PRO_PURCHASE_TOKEN, null],
      [User.PRO_PURCHASED_AT, null],
    ],
    [
      [User.PRO_PURCHASE_TOKEN, paymentId],
      [User.ACODE_PRO, 1],
    ],
  );
}

async function updateRazorpayOrders() {
  const counts = { paid: 0, pending: 0, unpaid: 0, refunded: 0, errors: 0 };
  await syncPendingOrders(counts);
  await syncRefundsOnPaidOrders(counts);
  if (Object.values(counts).some(Boolean)) log.info('Razorpay orders synced', counts);
}

module.exports = updateRazorpayOrders;
