const Entity = require('./entity');
const { STORES } = require('../../shared/proLink');
const db = require('../lib/db');

// Pro that was bought in a store and the account it belongs to. The app links it with the token of the purchase, which counts
// as approved at once (`decided_by` stays empty). On the website people ask with the order id, and an admin decides. The store
// has confirmed the order in both cases (lib/proStoreOrder.js). A purchase belongs to the first account that asks, which the
// second index enforces, until that request is rejected, removed or withdrawn or the account is deleted. An account can have
// several purchases, and keeps Pro as long as one of them is left.
// `package_name` is the app on Google Play, because a refund of the paid app has to be looked up (lib/refundPurchase.js).
// AUTOINCREMENT never gives the id of a withdrawn request to a new one, which an admin who still sees the old one would approve.
// The receipt comes last, so that reading a request doesn't load it. It is deleted some time after the decision.
const table = `CREATE TABLE IF NOT EXISTS pro_link_request (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES user(id),
  store TEXT NOT NULL CHECK (store IN ('app_store', 'google_play')),
  order_id TEXT NOT NULL,
  purchase_id TEXT NOT NULL,
  purchased_at TEXT NOT NULL,
  package_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'removed')),
  reason TEXT,
  created_at TIMESTAMP DEFAULT (current_timestamp),
  decided_at TIMESTAMP,
  decided_by INTEGER REFERENCES user(id),
  receipt_type TEXT,
  receipt BLOB
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pro_link_request_pending ON pro_link_request (user_id) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS idx_pro_link_request_purchase ON pro_link_request (store, purchase_id) WHERE status IN ('pending', 'approved');
CREATE INDEX IF NOT EXISTS idx_pro_link_request_status ON pro_link_request (status, id)`;

/** An empty search matches everything. */
const MATCHES = "instr(lower(u.name || ' ' || u.email || ' ' || r.order_id), lower(?))";

/** @typedef {'pending' | 'approved' | 'rejected' | 'removed'} Status `removed` was approved before */

/** Something that the person or the admin has to know, with the status to answer with. */
class ProLinkError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

class ProLinkRequest extends Entity {
  STATUS_PENDING = 'pending';
  STATUS_APPROVED = 'approved';
  STATUS_REJECTED = 'rejected';
  STATUS_REMOVED = 'removed';
  STATUSES = [this.STATUS_PENDING, this.STATUS_APPROVED, this.STATUS_REJECTED, this.STATUS_REMOVED];

  REASON_MAX_LENGTH = 500;
  /** How long a receipt is kept after the decision, as an SQLite date modifier. */
  RECEIPT_KEPT_FOR = '-30 days';

  constructor() {
    super(table);
  }

  /** The request of an account that waits, or the one that was decided last, without its receipt. The app adds newer rows. */
  latestOf(userId) {
    return db
      .prepare(
        `SELECT id, store, order_id, status, reason, created_at, decided_at FROM pro_link_request
         WHERE user_id = ? ORDER BY decided_at DESC NULLS FIRST, id DESC LIMIT 1`,
      )
      .get(userId);
  }

  /**
   * Refuses what can't be linked, also for another request with the same purchase.
   * @param {{ userId: number, store: string, orderId: string, purchaseId?: string }} request Without a `purchaseId`, only the
   * order id is compared, which saves asking the store
   */
  check({ userId, store, orderId, purchaseId = orderId }) {
    const user = db.prepare('SELECT role, acode_pro FROM user WHERE id = ?').get(userId);
    if (!user || user.role === 'deleted') throw new ProLinkError(401, 'Please sign in again.');
    if (user.acode_pro) throw new ProLinkError(400, 'Your account already has Acode Pro.');
    if (this.latestOf(userId)?.status === this.STATUS_PENDING) {
      throw new ProLinkError(409, 'You already have a request waiting. Withdraw it to send another one.');
    }
    const taken = db
      .prepare('SELECT 1 FROM pro_link_request WHERE store = ? AND (purchase_id = ? OR order_id = ?) AND status IN (?, ?)')
      .get(store, purchaseId, orderId, this.STATUS_PENDING, this.STATUS_APPROVED);
    if (taken) {
      throw new ProLinkError(
        409,
        'Another Acode account has already used this order. Sign in to that account, or write to contact@acode.app if it isn’t yours.',
      );
    }
  }

  /**
   * @param {object} request
   * @param {number} request.userId
   * @param {string} request.store
   * @param {string} request.orderId
   * @param {string} request.purchaseId
   * @param {string} request.purchasedAt
   * @param {string} [request.packageName]
   * @param {{ type: string, content: Buffer }} request.receipt
   */
  add({ userId, store, orderId, purchaseId, purchasedAt, packageName = null, receipt }) {
    const add = db.transaction(() => {
      // Again, because both can have changed while the store was asked.
      this.check({ userId, store, orderId, purchaseId });
      db.prepare(
        `INSERT INTO pro_link_request (user_id, store, order_id, purchase_id, purchased_at, package_name, receipt_type, receipt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(userId, store, orderId, purchaseId, purchasedAt, packageName, receipt.type, receipt.content);
    });
    add.immediate();
  }

  /** @returns {boolean} false if no request was waiting */
  withdraw(userId) {
    return db.prepare('DELETE FROM pro_link_request WHERE user_id = ? AND status = ?').run(userId, this.STATUS_PENDING).changes > 0;
  }

  countPending() {
    return db.prepare('SELECT COUNT(*) FROM pro_link_request WHERE status = ?').pluck().get(this.STATUS_PENDING);
  }

  /**
   * For the admin panel: those that wait longest first, and the latest decisions first.
   * @param {Status} status
   * @param {object} [options]
   * @param {string} [options.search] a part of the name, the email or the order id
   */
  list(status, { search = '', page = 1, limit = 100 } = {}) {
    const order = status === this.STATUS_PENDING ? 'r.id' : 'r.decided_at DESC, r.id DESC';
    return db
      .prepare(
        `SELECT r.id, r.user_id, r.store, r.order_id, r.purchased_at, r.status, r.reason, r.created_at, r.decided_at, r.receipt_type,
           u.name AS user_name, u.email AS user_email, a.name AS decided_by_name,
           (SELECT COUNT(*) FROM pro_link_request o WHERE o.user_id = r.user_id AND o.status = 'approved')
             + (COALESCE(u.pro_purchase_token, u.pro_purchased_at) IS NOT NULL) AS pro_purchases
         FROM pro_link_request r JOIN user u ON u.id = r.user_id LEFT JOIN user a ON a.id = r.decided_by
         WHERE r.status = ? AND ${MATCHES} ORDER BY ${order} LIMIT ? OFFSET ?`,
      )
      .all(status, search, limit, (page - 1) * limit);
  }

  /** How many `list` finds on all pages. */
  count(status, search = '') {
    return db
      .prepare(`SELECT COUNT(*) FROM pro_link_request r JOIN user u ON u.id = r.user_id WHERE r.status = ? AND ${MATCHES}`)
      .pluck()
      .get(status, search);
  }

  /** The linked orders of an app on Google Play. */
  approvedOrders(packageName) {
    return db
      .prepare("SELECT purchase_id FROM pro_link_request WHERE store = 'google_play' AND package_name = ? AND status = ?")
      .pluck()
      .all(packageName, this.STATUS_APPROVED);
  }

  /** @returns {{ type: string, content: Buffer } | undefined} */
  receiptOf(id) {
    return db.prepare('SELECT receipt_type AS type, receipt AS content FROM pro_link_request WHERE id = ? AND receipt IS NOT NULL').get(id);
  }

  /** A request that waits, for its order to be checked once more before `approve`. */
  waiting(id) {
    return this.#find(id, [this.STATUS_PENDING]);
  }

  /**
   * Adds Pro to the account, or one more purchase of it. The account gets no payment id and no purchase date, because these are for payments on the website:
   * they would offer a refund there and list the order as one of Razorpay.
   */
  approve(id, adminId) {
    const approve = db.transaction(() => {
      const request = this.#find(id, [this.STATUS_PENDING]);
      this.#addPro(request.user_id);
      this.#decide(id, this.STATUS_APPROVED, null, adminId);
      return request;
    });
    return approve.immediate();
  }

  reject(id, reason, adminId) {
    const reject = db.transaction(() => {
      const request = this.#find(id, [this.STATUS_PENDING]);
      this.#decide(id, this.STATUS_REJECTED, reason, adminId);
      return request;
    });
    return reject.immediate();
  }

  /**
   * Links a purchase that the app proved to have, without a review.
   * @param {object} purchase
   * @param {number} purchase.userId
   * @param {string} purchase.store
   * @param {string} purchase.purchaseId
   * @param {string} purchase.purchasedAt
   * @param {string} [purchase.packageName]
   * @returns {'linked' | 'taken' | 'reserved' | 'removed'} `taken` if another account has it, `reserved` if another one asked
   * for it and waits, `removed` if an admin took it from this one
   */
  link({ userId, store, purchaseId, purchasedAt, packageName = null }) {
    const link = db.transaction(() => {
      // It can have been deleted while the store was asked.
      const role = db.prepare('SELECT role FROM user WHERE id = ?').pluck().get(userId);
      if (!role || role === 'deleted') throw new ProLinkError(401, 'Please sign in again.');
      const current = db
        .prepare('SELECT id, user_id, status FROM pro_link_request WHERE store = ? AND purchase_id = ? AND status IN (?, ?)')
        .get(store, purchaseId, this.STATUS_PENDING, this.STATUS_APPROVED);
      if (current && current.user_id !== userId) return current.status === this.STATUS_PENDING ? 'reserved' : 'taken';
      if (!current) {
        // Otherwise the app would undo the decision the next time it starts.
        const removed = db
          .prepare('SELECT 1 FROM pro_link_request WHERE user_id = ? AND store = ? AND purchase_id = ? AND status = ? AND decided_by IS NOT NULL')
          .get(userId, store, purchaseId, this.STATUS_REMOVED);
        if (removed) return 'removed';
        db.prepare(
          `INSERT INTO pro_link_request (user_id, store, order_id, purchase_id, purchased_at, package_name, status, decided_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, current_timestamp)`,
        ).run(userId, store, purchaseId, purchaseId, purchasedAt, packageName, this.STATUS_APPROVED);
      } else if (current.status === this.STATUS_PENDING) {
        this.#decide(current.id, this.STATUS_APPROVED, null, null);
      }
      this.#addPro(userId);
      return 'linked';
    });
    return link.immediate();
  }

  /**
   * Takes a purchase from an account again. Pro stays if the account has another one, or paid for it on the website, which older
   * payments only show by their date. The receipt goes too, because `deleteOldReceipts` would count from now.
   */
  remove(id, reason, adminId) {
    const remove = db.transaction(() => {
      const request = this.#find(id, [this.STATUS_APPROVED]);
      this.#decide(id, this.STATUS_REMOVED, reason, adminId);
      db.prepare('UPDATE pro_link_request SET receipt = NULL, receipt_type = NULL WHERE id = ?').run(id);
      const { changes } = db
        .prepare(
          `UPDATE user SET acode_pro = 0 WHERE id = ? AND acode_pro = 1 AND pro_purchase_token IS NULL AND pro_purchased_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM pro_link_request WHERE user_id = user.id AND status = ?)`,
        )
        .run(request.user_id, this.STATUS_APPROVED);
      return { ...request, lostPro: changes > 0 };
    });
    return remove.immediate();
  }

  /**
   * Removes a purchase that the store refunded. One that still waits stays, because approving it asks the store again.
   * @returns {object | undefined} what `remove` returns, or nothing if the purchase isn't linked
   */
  refund(store, purchaseId) {
    const linked = db
      .prepare('SELECT id FROM pro_link_request WHERE store = ? AND purchase_id = ? AND status = ?')
      .pluck()
      .get(store, purchaseId, this.STATUS_APPROVED);
    return linked && this.remove(linked, `${STORES[store].label} refunded this purchase.`, null);
  }

  /** The order id stays, because it shows which orders are used. */
  deleteOldReceipts() {
    return db
      .prepare(
        `UPDATE pro_link_request SET receipt = NULL, receipt_type = NULL
         WHERE receipt IS NOT NULL AND status <> ? AND decided_at <= datetime('now', ?)`,
      )
      .run(this.STATUS_PENDING, this.RECEIPT_KEPT_FOR).changes;
  }

  #addPro(userId) {
    db.prepare('UPDATE user SET acode_pro = 1 WHERE id = ? AND acode_pro IS NOT 1').run(userId);
  }

  #find(id, statuses) {
    const request = db
      .prepare(
        `SELECT r.id, r.user_id, r.store, r.order_id, r.status, u.name AS user_name, u.email AS user_email
         FROM pro_link_request r JOIN user u ON u.id = r.user_id WHERE r.id = ?`,
      )
      .get(id);
    if (!request) throw new ProLinkError(404, 'This request was withdrawn.');
    if (!statuses.includes(request.status)) throw new ProLinkError(409, `This request is ${request.status} by now.`);
    return request;
  }

  #decide(id, status, reason, adminId) {
    db.prepare('UPDATE pro_link_request SET status = ?, reason = ?, decided_at = current_timestamp, decided_by = ? WHERE id = ?').run(
      status,
      reason,
      adminId,
      id,
    );
  }
}

module.exports = Object.assign(new ProLinkRequest(), { ProLinkError });
