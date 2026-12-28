const Entity = require('../entities/entity');
const RazorpayOrder = require('../entities/razorpayOrder');
const Sponsor = require('../entities/sponsor');
const getRazorpay = require('./razorpay');
const notifyPurchase = require('./notifyPurchase');
const log = require('./log')('sponsor');

const TERM = 30 * 24 * 60 * 60 * 1000;

/**
 * Activates a paid sponsorship. The page, the webhooks and the order check all call this for the same payment, in any
 * order, so it is one statement: only one of them activates it and sends the email.
 * @param {string} orderId
 * @param {string | null} [paymentId] `order.paid` comes without it. Refunds are found by it, so it is looked up then
 * @param {string | null} [userId] of the buyer, for the log. Our own order can be deleted already
 */
async function activateSponsor(orderId, paymentId, userId) {
  const payment = paymentId || (await capturedPayment(orderId));
  const expiresAt = new Date(Date.now() + TERM).toISOString();
  // The token is the order until the payment is known. The term starts with the first call. A pending row can still have
  // the end of an earlier sponsorship, because renewals once reused their row.
  const [activated] = await Entity.execSql(
    `UPDATE sponsor SET status = ?, token = COALESCE(?, token),
       expires_at = CASE WHEN status = ? THEN ? ELSE COALESCE(expires_at, ?) END
     WHERE order_id = ? AND (status = ? OR (status = ? AND token = order_id AND ? IS NOT NULL))
     RETURNING id`,
    [Sponsor.STATE_PURCHASED, payment, Sponsor.STATE_PENDING, expiresAt, expiresAt, orderId, Sponsor.STATE_PENDING, Sponsor.STATE_PURCHASED, payment],
    Sponsor,
  );
  if (!activated) {
    const [sponsor] = await Sponsor.get([Sponsor.ID], [Sponsor.ORDER_ID, orderId]);
    // Such as one that was deleted while its payment window was open. Someone has to refund or add it.
    if (!sponsor) {
      const [order] = await RazorpayOrder.get([RazorpayOrder.ID, RazorpayOrder.USER_ID], [RazorpayOrder.RAZORPAY_ORDER_ID, orderId]);
      log.error('Sponsor order is paid, but there is no sponsorship for it', { order: order?.id, user: order?.user_id ?? userId });
    }
  }
  // Without a payment, the next call that knows it does the rest.
  if (!activated || !payment) return;
  await RazorpayOrder.update([[RazorpayOrder.RAZORPAY_PAYMENT_ID, payment]], [RazorpayOrder.RAZORPAY_ORDER_ID, orderId]);
  notifyPurchase(payment).catch((error) => log.error('Sponsor email not sent', { error, sponsor: activated.id }));
}

async function capturedPayment(orderId) {
  try {
    const { items } = await getRazorpay().orders.fetchPayments(orderId);
    return items?.find(({ status }) => status === 'captured')?.id ?? null;
  } catch (error) {
    log.warn('Payment of a sponsor order not looked up', { error: error.error?.description || error.message });
    return null;
  }
}

module.exports = activateSponsor;
