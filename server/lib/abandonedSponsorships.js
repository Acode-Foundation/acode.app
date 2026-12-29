const Entity = require('../entities/entity');
const Sponsor = require('../entities/sponsor');
const { removeSponsorImage } = require('./sponsorImage');
const log = require('./log')('sponsor');

/**
 * Deletes sponsorships from the website that were never paid, with their order and logo. Every attempt is a new one, and
 * the order check asks Razorpay about each open order every 15 minutes. Renewals once reused their row and order, so the
 * last change of the order counts too.
 * @param {string} before UTC, as stored by SQLite
 */
async function deleteAbandonedSponsorships(before) {
  const abandoned = await Entity.execSql(
    `DELETE FROM sponsor
     WHERE package_name = 'web' AND status = ? AND created_at < ?
       AND NOT EXISTS (
         SELECT 1 FROM razorpay_order ro
         WHERE ro.razorpay_order_id = sponsor.order_id
           AND (ro.status NOT IN ('created', 'failed', 'cancelled') OR ro.updated_at >= ?)
       )
     RETURNING order_id, image`,
    [Sponsor.STATE_PENDING, before, before],
    Sponsor,
  );
  for (const { order_id: orderId, image } of abandoned) {
    await Entity.execSql(
      "DELETE FROM razorpay_order WHERE razorpay_order_id = ? AND status IN ('created', 'failed', 'cancelled')",
      [orderId],
      Sponsor,
    );
    if (image) await removeSponsorImage(image).catch((error) => log.warn('Logo of an unpaid sponsorship not deleted', { error }));
  }
}

module.exports = deleteAbandonedSponsorships;
