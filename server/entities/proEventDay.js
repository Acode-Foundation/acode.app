const Entity = require('./entity');

// Daily totals only: no user, device or IP address is stored.
const table = `CREATE TABLE IF NOT EXISTS pro_event_day (
  day TEXT NOT NULL,
  event TEXT NOT NULL,
  source TEXT NOT NULL,
  platform TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(day, event, source, platform)
);`;

class ProEventDay extends Entity {
  DAY = 'day';
  EVENT = 'event';
  SOURCE = 'source';
  PLATFORM = 'platform';
  COUNT = 'count';

  constructor() {
    super(table);
  }
}

module.exports = new ProEventDay();
