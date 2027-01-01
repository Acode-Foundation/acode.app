const crypto = require('node:crypto');
const path = require('node:path');
const { config } = require('dotenv');
const db = require('../lib/db');
const { revokeAppleToken, logAppleError } = require('../lib/appleOAuth');
const { removeSponsorImage } = require('../lib/sponsorImage');
const { NO_PASSWORD, hashPassword, hashPasswordSync } = require('../password');
const log = require('../lib/log')('sponsor');
const Entity = require('./entity');
// Loaded for their tables: account deletion revokes the user's API keys and deletes synced settings and receipts.
require('./apiKey');
require('./userSettings');
require('./proLinkRequest');
require('./purchaseOrder');

config({ path: path.resolve(__dirname, '../../.env'), quiet: true });

const table = `create table if not exists user (
  id integer primary key,
  name text not null,
  email text not null unique,
  github text,
  website text,
  role text default 'user',
  threshold integer default 1000,
  password text not null,
  verified boolean default false,
  acode_pro boolean default false,
  pro_purchase_token text,
  pro_purchased_at timestamp,
  github_id text unique,
  google_id text unique,
  apple_id text,
  apple_refresh_token text,
  avatar_url text,
  x text,
  linkedin text,
  primary_auth text default 'email',
  created_at timestamp default current_timestamp,
  updated_at timestamp default current_timestamp
);

create trigger if not exists user_updated_at
  after update on user
  for each row
  begin
    update user set updated_at = current_timestamp where id = old.id;
  end`;

class User extends Entity {
  ID = 'id';
  NAME = 'name';
  ROLE = 'role';
  EMAIL = 'email';
  GITHUB = 'github';
  WEBSITE = 'website';
  GITHUB_ID = 'github_id';
  GOOGLE_ID = 'google_id';
  APPLE_ID = 'apple_id';
  APPLE_REFRESH_TOKEN = 'apple_refresh_token';
  AVATAR_URL = 'avatar_url';
  PRIMARY_AUTH = 'primary_auth';
  PASSWORD = 'password';
  VERIFIED = 'verified';
  THRESHOLD = 'threshold';
  ACODE_PRO = 'acode_pro';
  PRO_PURCHASE_TOKEN = 'pro_purchase_token';
  PRO_PURCHASED_AT = 'pro_purchased_at';
  CREATED_AT = 'created_at';
  UPDATED_AT = 'updated_at';
  X = 'x';
  LINKEDIN = 'linkedin';

  ROLE_DELETED = 'deleted';

  constructor() {
    super(table);
    this.init();
  }

  async init() {
    // This runs before additive migrations, so avoid projecting new columns here.
    const admin = await this.count([this.EMAIL, process.env.ADMIN_EMAIL]);
    if (!admin) {
      const { ADMIN_NAME, ADMIN_EMAIL, ADMIN_GITHUB, ADMIN_WEBSITE, ADMIN_PASSWORD } = process.env;
      // Several workers can get here at the first start.
      db.prepare(
        `INSERT INTO user (role, name, email, github, website, password) VALUES ('admin', ?, ?, ?, ?, ?)
         ON CONFLICT (email) DO NOTHING`,
      ).run(ADMIN_NAME, ADMIN_EMAIL, ADMIN_GITHUB, ADMIN_WEBSITE, hashPasswordSync(ADMIN_PASSWORD));
    }
  }

  /**
   * Saves a new password and ends the logins of whoever knew the old one, along with app sign-ins under way.
   * All or nothing, so that a failed change can be repeated.
   * @param {number} id
   * @param {string} password
   * @param {{ email: string } | { token: string, password: string }} checked what allowed the change: the email of a reset,
   * or the login, which stays, and the old password as it is stored
   * @returns {Promise<boolean>} false if nothing was saved, because one of them changed meanwhile or the account was deleted
   */
  async changePassword(id, password, checked) {
    const hash = await hashPassword(password);
    const change = db.transaction(() => {
      const account = db.prepare('SELECT email, password FROM user WHERE id = ?').get(id);
      if (checked.token) {
        const hasLogin = db.prepare('SELECT 1 FROM login WHERE user_id = ? AND token = ?').get(id, checked.token);
        if (!hasLogin || account.password !== checked.password) return false;
      } else if (account?.email !== checked.email) {
        // Also after a deletion, which replaces the email.
        return false;
      }
      db.prepare('UPDATE user SET password = ? WHERE id = ?').run(hash, id);
      db.prepare('DELETE FROM login WHERE user_id = ? AND token <> ?').run(id, checked.token ?? '');
      db.prepare('DELETE FROM app_auth_code WHERE user_id = ?').run(id);
      return true;
    });
    return change.immediate();
  }

  /**
   * Saves the same password again in the way it is done now, unless it was changed since it was checked.
   * @param {number} id
   * @param {string} password
   * @param {string} checkedPassword as it is stored
   */
  async renewPasswordHash(id, password, checkedPassword) {
    const hash = await hashPassword(password);
    db.prepare('UPDATE user SET password = ? WHERE id = ? AND password = ?').run(hash, id, checkedPassword);
  }

  /**
   * The owner of what is bought without an account, so that an order always has a user. Nobody can sign in to it, and
   * the role of deleted accounts keeps it out of mailings, transfers and verification.
   * @returns {Promise<number>} its id
   */
  async getGuestId() {
    const email = 'guest@acode.invalid';
    // Does nothing if it exists, also when two requests are the first.
    await this.insertOrIgnore([this.NAME, 'Guest'], [this.EMAIL, email], [this.ROLE, this.ROLE_DELETED], [this.PASSWORD, NO_PASSWORD]);
    const [guest] = await this.get([this.ID], [this.EMAIL, email]);
    return guest.id;
  }

  /**
   * Removes Pro that was paid for on the website, after a refund. It stays if Pro from a store is linked to the account.
   * @param {string} paymentId
   */
  removeWebsitePro(paymentId) {
    db.prepare(
      `UPDATE user
       SET acode_pro = EXISTS (SELECT 1 FROM pro_link_request WHERE user_id = user.id AND status = 'approved'),
           pro_purchase_token = NULL,
           pro_purchased_at = NULL
       WHERE pro_purchase_token = ?`,
    ).run(paymentId);
  }

  /**
   * Lets plugins that a deleted account bought on Google Play be linked to another one. The order itself stays, because the
   * developer earned from it.
   * @param {number} userId
   */
  releasePlugins(userId) {
    db.prepare("UPDATE purchase_order SET user_id = NULL WHERE user_id = ? AND COALESCE(provider, 'google_play') = 'google_play'").run(userId);
  }

  async delete(where) {
    const [column, id, comparison = '='] = Array.isArray(where) ? where : [];
    const isExactIdCondition = column === this.ID && id != null && !Array.isArray(id) && comparison === '=' && where.length <= 3;
    if (!isExactIdCondition) throw new Error('User deletion requires an exact ID condition');

    const [row] = await this.get([this.ID, this.EMAIL, this.ROLE], [this.ID, id]);
    if (!row) {
      throw new Error('User not found');
    }
    if (row.role === this.ROLE_DELETED) return [];
    if (row.role === 'admin') {
      throw new Error('Admin accounts cannot be deleted');
    }

    // Erasure must remain available when Apple is unreachable or the credential
    // is lost. Unlinking still requires successful revocation before clearing it.
    try {
      await this.revokeAppleAuthorization(row.id);
    } catch (error) {
      logAppleError('account deletion revocation', error);
    }

    const email = `deleted-user-${row.id}-${crypto.randomUUID()}@acode.invalid`;
    const anonymize = db.transaction(() => {
      const logos = db.prepare("SELECT image FROM sponsor WHERE user_id = ? AND image != ''").pluck().all(row.id);
      db.prepare('DELETE FROM login WHERE user_id = ?').run(row.id);
      db.prepare('DELETE FROM app_auth_code WHERE user_id = ?').run(row.id);
      db.prepare('DELETE FROM api_key WHERE user_id = ?').run(row.id);
      db.prepare('DELETE FROM user_settings_history WHERE user_id = ?').run(row.id);
      db.prepare('DELETE FROM user_settings WHERE user_id = ?').run(row.id);
      // With this, a store purchase of Pro can be linked to another account.
      db.prepare('DELETE FROM pro_link_request WHERE user_id = ?').run(row.id);
      this.releasePlugins(row.id);
      db.prepare('DELETE FROM otp WHERE email = ? OR email LIKE ? OR email LIKE ?').run(
        row.email,
        `account-delete:${row.id}:%`,
        `api-key:${row.id}:%`,
      );
      db.prepare(
        `UPDATE payment_method
         SET paypal_email = NULL,
             bank_name = NULL,
             bank_ifsc_code = NULL,
             bank_swift_code = NULL,
             bank_account_number = NULL,
             bank_account_holder = NULL,
             bank_account_type = NULL,
             wallet_address = NULL,
             wallet_type = NULL,
             bank_country = NULL,
             bank_routing_code = NULL,
             bank_address = NULL,
             bank_account_holder_address = NULL,
             is_default = 0,
             is_deleted = 1
         WHERE user_id = ?`,
      ).run(row.id);
      db.prepare(
        `UPDATE sponsor
         SET name = 'Deleted User',
             email = ?,
             website = NULL,
             image = NULL,
             tagline = NULL,
             public = 0
         WHERE user_id = ?`,
      ).run(email, row.id);
      db.prepare(
        `UPDATE user
         SET name = 'Deleted User',
             email = ?,
             role = ?,
             password = ?,
             github = NULL,
             website = NULL,
             verified = 0,
             acode_pro = 0,
             pro_purchase_token = NULL,
             github_id = NULL,
             google_id = NULL,
             apple_id = NULL,
             apple_refresh_token = NULL,
             avatar_url = NULL,
             x = NULL,
             linkedin = NULL,
             primary_auth = NULL
         WHERE id = ?`,
      ).run(email, this.ROLE_DELETED, NO_PASSWORD, row.id);
      return logos;
    });

    // With the write lock from its start: it reads first, and SQLite refuses such a transaction at once, without waiting,
    // when another worker writes in between.
    // Only once the account is gone, so that a failed deletion keeps the logos. Anyone with the address of one could open it.
    for (const logo of anonymize.immediate()) {
      await removeSponsorImage(logo).catch((error) => log.warn('Logo of a deleted account not deleted', { error }));
    }
    return [];
  }

  async revokeAppleAuthorization(id) {
    const row = db.prepare('SELECT apple_id, apple_refresh_token FROM user WHERE id = ?').get(id);
    if (!row?.apple_id) return;
    if (!row.apple_refresh_token) {
      throw Object.assign(new Error('Apple revocation credential is missing'), { code: 'APPLE_REVOCATION_CREDENTIAL_MISSING' });
    }
    await revokeAppleToken(row.apple_refresh_token);
    return row;
  }

  getUsersByFilter(filter) {
    let sql;
    switch (filter) {
      case 'with_plugins':
        sql = `SELECT DISTINCT u.name, u.email FROM user u
          INNER JOIN plugin p ON u.id = p.user_id
          WHERE u.role NOT IN ('admin', 'deleted') AND p.status != 3`;
        break;
      case 'with_paid_plugins':
        sql = `SELECT DISTINCT u.name, u.email FROM user u
          INNER JOIN plugin p ON u.id = p.user_id
          WHERE u.role NOT IN ('admin', 'deleted') AND p.price > 0 AND p.status != 3`;
        break;
      case 'with_payment':
        sql = `SELECT DISTINCT u.name, u.email FROM user u
          INNER JOIN payment pay ON u.id = pay.user_id
          WHERE u.role NOT IN ('admin', 'deleted') AND pay.status = 1`;
        break;
      default:
        sql = `SELECT name, email FROM user WHERE role NOT IN ('admin', 'deleted')`;
    }
    return Entity.execSql(sql, [], this);
  }

  async countUsersByFilter(filter) {
    let sql;
    switch (filter) {
      case 'with_plugins':
        sql = `SELECT COUNT(DISTINCT u.id) as count FROM user u
          INNER JOIN plugin p ON u.id = p.user_id
          WHERE u.role NOT IN ('admin', 'deleted') AND p.status != 3`;
        break;
      case 'with_paid_plugins':
        sql = `SELECT COUNT(DISTINCT u.id) as count FROM user u
          INNER JOIN plugin p ON u.id = p.user_id
          WHERE u.role NOT IN ('admin', 'deleted') AND p.price > 0 AND p.status != 3`;
        break;
      case 'with_payment':
        sql = `SELECT COUNT(DISTINCT u.id) as count FROM user u
          INNER JOIN payment pay ON u.id = pay.user_id
          WHERE u.role NOT IN ('admin', 'deleted') AND pay.status = 1`;
        break;
      default:
        sql = `SELECT COUNT(*) as count FROM user WHERE role NOT IN ('admin', 'deleted')`;
    }
    const [{ count }] = await Entity.execSql(sql, [], this);
    return count;
  }

  get columns() {
    return [
      this.X,
      this.ID,
      this.NAME,
      this.ROLE,
      this.EMAIL,
      this.GITHUB,
      this.WEBSITE,
      this.LINKEDIN,
      this.PASSWORD,
      this.VERIFIED,
      this.THRESHOLD,
      this.ACODE_PRO,
      this.GITHUB_ID,
      this.GOOGLE_ID,
      this.APPLE_ID,
      this.AVATAR_URL,
      this.CREATED_AT,
      this.UPDATED_AT,
      this.PRIMARY_AUTH,
      this.PRO_PURCHASED_AT,
      this.PRO_PURCHASE_TOKEN,
    ];
  }

  /** What anyone may see on a profile: no email, auth or purchase details. */
  get publicColumns() {
    return [this.X, this.ID, this.NAME, this.GITHUB, this.WEBSITE, this.VERIFIED, this.LINKEDIN, this.ACODE_PRO, this.AVATAR_URL, this.CREATED_AT];
  }

  get safeColumns() {
    return [
      this.X,
      this.ID,
      this.NAME,
      this.ROLE,
      this.EMAIL,
      this.GITHUB,
      this.WEBSITE,
      this.VERIFIED,
      this.LINKEDIN,
      this.THRESHOLD,
      this.ACODE_PRO,
      this.AVATAR_URL,
      this.CREATED_AT,
      this.UPDATED_AT,
      this.PRIMARY_AUTH,
      this.PRO_PURCHASED_AT,
      'github_id IS NOT NULL AS github_id',
      'google_id IS NOT NULL AS google_id',
      'apple_id IS NOT NULL AS apple_id',
    ];
  }

  get initialColumns() {
    return [
      this.X,
      this.ID,
      this.NAME,
      this.ROLE,
      this.EMAIL,
      this.VERIFIED,
      this.LINKEDIN,
      this.THRESHOLD,
      this.ACODE_PRO,
      this.GITHUB_ID,
      this.GOOGLE_ID,
      this.APPLE_ID,
      this.PRIMARY_AUTH,
      this.AVATAR_URL,
      `IFNULL(github, '') as github`,
      `IFNULL(website, '') as website`,
      this.PASSWORD,
      this.CREATED_AT,
      this.UPDATED_AT,
      this.PRO_PURCHASED_AT,
      this.PRO_PURCHASE_TOKEN,
    ];
  }
}

module.exports = new User();
