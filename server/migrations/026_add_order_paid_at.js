module.exports = {
  version: 26,
  name: 'add_order_paid_at',
  up(db) {
    // An order keeps the date of the first try to pay, and `updated_at` changes with a refund. Older orders stay without one,
    // because filling it in would change `updated_at`. A trigger, because several places mark an order as paid.
    db.exec(`ALTER TABLE razorpay_order ADD COLUMN paid_at DATETIME;
    CREATE TRIGGER razorpay_order_paid_at AFTER UPDATE OF status ON razorpay_order
      WHEN NEW.status = 'paid' AND NEW.paid_at IS NULL
      BEGIN
        UPDATE razorpay_order SET paid_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
      END;`);
  },
};
