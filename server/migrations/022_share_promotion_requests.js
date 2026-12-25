module.exports = {
  version: 22,
  name: 'share_promotion_requests',
  up(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS promotion_request_day (
      day TEXT NOT NULL,
      origin TEXT NOT NULL,
      device TEXT NOT NULL,
      os TEXT NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(day, origin, device, os)
    )`);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='promotion_view_day'").get()) return;
    // Every request used to add one to each active promotion, so the highest count is the number of requests.
    // It is slightly low for a day on which one promotion replaced another.
    db.exec(`INSERT INTO promotion_request_day(day,origin,device,os,requests)
      SELECT day,origin,device,os,MAX(requests) FROM promotion_view_day WHERE requests>0 GROUP BY day,origin,device,os
      ON CONFLICT(day,origin,device,os) DO UPDATE SET requests=requests+excluded.requests`);
  },
};
