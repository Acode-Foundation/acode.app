module.exports = {
  version: 25,
  name: 'add_store_sales',
  up(db) {
    // Filled by server/lib/storeSales.js. Totals only: no orders, buyers or countries.
    db.exec(`CREATE TABLE IF NOT EXISTS store_sales_day (
      store TEXT NOT NULL,
      period TEXT NOT NULL,
      day TEXT NOT NULL,
      product TEXT NOT NULL,
      orders INTEGER NOT NULL DEFAULT 0,
      refunds INTEGER NOT NULL DEFAULT 0,
      revenue REAL NOT NULL DEFAULT 0,
      fee REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (store, period, day, product)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS store_sales_period (
      store TEXT NOT NULL,
      period TEXT NOT NULL,
      source TEXT NOT NULL,
      synced_at TEXT NOT NULL,
      PRIMARY KEY (store, period)
    ) WITHOUT ROWID;`);
  },
};
