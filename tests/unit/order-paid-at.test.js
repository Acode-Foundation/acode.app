import fs from 'node:fs';
import Database from 'better-sqlite3';
import migration from '../../server/migrations/026_add_order_paid_at';

const [, table] = fs.readFileSync(new URL('../../server/entities/razorpayOrder.js', import.meta.url), 'utf8').match(/const table = `([^`]+)`/);

it('keeps the date of the payment of an order, also after a refund', () => {
  const db = new Database(':memory:');
  // Without the tables of users and plugins.
  db.pragma('foreign_keys = OFF');
  db.exec(table);
  const add = db.prepare(
    "INSERT INTO razorpay_order (razorpay_order_id, user_id, product_type, amount, amount_inr, status, updated_at) VALUES (?, 1, 'acode_pro', 1, 1, ?, '2026-01-01 00:00:00')",
  );
  add.run('old', 'paid');
  add.run('new', 'created');
  migration.up(db);
  const order = (id) => db.prepare('SELECT status, paid_at, updated_at FROM razorpay_order WHERE razorpay_order_id = ?').get(id);
  // Orders from before are not touched.
  expect(order('old')).toEqual({ status: 'paid', paid_at: null, updated_at: '2026-01-01 00:00:00' });

  const set = (status) => db.prepare("UPDATE razorpay_order SET status = ? WHERE razorpay_order_id = 'new'").run(status);
  set('pending');
  expect(order('new').paid_at).toBeNull();
  set('paid');
  expect(order('new').paid_at).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  db.exec("UPDATE razorpay_order SET paid_at = '2026-02-01 00:00:00' WHERE razorpay_order_id = 'new'");
  for (const status of ['paid', 'refunding', 'refunded']) {
    set(status);
    expect(order('new')).toMatchObject({ status, paid_at: '2026-02-01 00:00:00' });
  }
  db.close();
});
