const Entity = require('./entity');
require('./promotion');

// Daily totals only: no user, device ID or IP address is stored.
const table = `CREATE TABLE IF NOT EXISTS promotion_view_day (
  promotion_id TEXT NOT NULL REFERENCES promotion(id),
  day TEXT NOT NULL,
  origin TEXT NOT NULL,
  device TEXT NOT NULL,
  os TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(promotion_id, day, origin, device, os)
);`;

class PromotionViewDay extends Entity {
  PROMOTION_ID = 'promotion_id';
  DAY = 'day';
  ORIGIN = 'origin';
  DEVICE = 'device';
  OS = 'os';
  REQUESTS = 'requests';
  IMPRESSIONS = 'impressions';

  constructor() {
    super(table);
  }
}

module.exports = new PromotionViewDay();
