const Entity = require('./entity');

// Daily totals only: no user, device ID or IP address is stored.
// One request returns every active promotion, so requests are counted once for the list, not per promotion.
const table = `CREATE TABLE IF NOT EXISTS promotion_request_day (
  day TEXT NOT NULL,
  origin TEXT NOT NULL,
  device TEXT NOT NULL,
  os TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(day, origin, device, os)
);`;

class PromotionRequestDay extends Entity {
  DAY = 'day';
  ORIGIN = 'origin';
  DEVICE = 'device';
  OS = 'os';
  REQUESTS = 'requests';

  constructor() {
    super(table);
  }
}

module.exports = new PromotionRequestDay();
