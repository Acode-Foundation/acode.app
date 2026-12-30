const Entity = require('./entity');

const table = `CREATE TABLE IF NOT EXISTS purchase_order (
  id INTEGER PRIMARY KEY,
  package TEXT NOT NULL,
  amount INTEGER NOT NULL,
  currency TEXT DEFAULT "INR",
  plugin_id INTEGER NOT NULL,
  order_id VARCHAR(255) UNIQUE,
  token TEXT NOT NULL UNIQUE,
  state INTEGER NOT NULL DEFAULT 2,
  user_id INTEGER,
  provider TEXT DEFAULT 'google_play',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (plugin_id) REFERENCES plugin(id),
  FOREIGN KEY (user_id) REFERENCES user(id)
);

CREATE TRIGGER IF NOT EXISTS orders_updated_at
  AFTER UPDATE ON purchase_order
  FOR EACH ROW
  BEGIN
    UPDATE purchase_order SET updated_at = CURRENT_TIMESTAMP WHERE id = old.id;
    END`;

class PurchaseOrder extends Entity {
  ID = 'id';
  TOKEN = 'token';
  PACKAGE = 'package';
  PLUGIN_ID = 'plugin_id';
  CREATED_AT = 'created_at';
  UPDATED_AT = 'updated_at';
  ORDER_ID = 'order_id';
  AMOUNT = 'amount';
  CURRENCY = 'currency';
  STATE = 'state';
  USER_ID = 'user_id';
  PROVIDER = 'provider';

  STATE_PURCHASED = 0;
  STATE_CANCELED = 1;
  STATE_PENDING = 2;

  PROVIDER_GOOGLE_PLAY = 'google_play';
  PROVIDER_RAZORPAY = 'razorpay';

  constructor() {
    super(table);
  }

  get minColumns() {
    return [this.PACKAGE, this.AMOUNT, this.CURRENCY, this.STATE, this.CREATED_AT, this.ORDER_ID, this.PROVIDER];
  }

  /**
   * Whether anyone bought a plugin on Google Play in a period. Only Google's reports tell what it pays for these.
   * @param {string} start first day, such as '2026-10-01'
   * @param {string} end the day after the last one
   * @returns {Promise<boolean>}
   */
  async hasGoogleSales(start, end) {
    // Older databases store the state as text, such as '0.0'.
    const order = await Entity.execSqlGet(
      `SELECT 1 FROM ${this.table} WHERE created_at >= ? AND created_at < ? AND provider IS NOT ? AND CAST(state AS REAL) = ? LIMIT 1`,
      [start, end, this.PROVIDER_RAZORPAY, this.STATE_PURCHASED],
      this,
    );
    return Boolean(order);
  }
}

module.exports = new PurchaseOrder();
