const { Router } = require('express');
require('../entities/promotionClickDay');
require('../entities/promotionViewDay');
require('../entities/promotionRequestDay');
const { listPromotions, recordImpression, recordRequest, promotionSource, trackingOrigin } = require('../lib/promotions');
const { promotionImpressionLimiter, promotionRequestLimiter } = require('../lib/rateLimits');
const log = require('../lib/log')('promo');
const router = Router();
router.get('/', promotionRequestLimiter, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    const origin = trackingOrigin();
    const source = promotionSource(req);
    const promotions = listPromotions();
    try {
      if (promotions.length && !req.skipPromotionCount) recordRequest(req);
    } catch (error) {
      log.error('Promotion request not counted', { error });
    }
    res.json(
      promotions.map(({ id, label, icon, link_text }) => ({
        id,
        label,
        icon,
        link_text,
        url: `${origin}/p/${encodeURIComponent(id)}?source=${source}`,
      })),
    );
  } catch (error) {
    next(error);
  }
});
router.post('/impressions', promotionImpressionLimiter, (req, res, next) => {
  try {
    if (!recordImpression(req.body?.id, req)) return res.status(400).json({ error: 'Unknown promotion' });
    res.sendStatus(204);
  } catch (error) {
    next(error);
  }
});
module.exports = router;
