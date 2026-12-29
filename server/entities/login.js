const crypto = require('node:crypto');
const moment = require('moment');
const db = require('../lib/db');
const Entity = require('./entity');

/** Devices and app editions that can stay signed in to one account. */
const MAX_APP_LOGINS = 10;
const APP_LOGIN_DAYS = 150;
const WEB_LOGIN_DAYS = 30;

const table = `create table if not exists login (
  id integer primary key,
  user_id integer not null,
  token text not null,
  type text default 'web',
  created_at timestamp default current_timestamp,
  expired_at date,
  foreign key (user_id) references user(id)
);
create index if not exists idx_login_user on login(user_id);`;

class Login extends Entity {
  ID = 'id';
  TYPE = 'type';
  TOKEN = 'token';
  USER_ID = 'user_id';
  CREATED_AT = 'created_at';
  EXPIRED_AT = 'expired_at';

  constructor() {
    super(table);
  }

  get columns() {
    return [this.ID, this.TYPE, this.USER_ID, this.TOKEN, this.CREATED_AT, this.EXPIRED_AT];
  }

  /**
   * Signs the user in on the website, unless the password was changed since it was checked.
   * @param {number} userId
   * @param {string} checkedPassword as it is stored
   * @returns {string | null} the token of the new login
   */
  addWebLogin(userId, checkedPassword) {
    const token = crypto.randomBytes(64).toString('hex');
    const expiredAt = moment().add(WEB_LOGIN_DAYS, 'day').format('YYYY-MM-DD HH:mm:ss.sss');
    const result = db
      .prepare(
        `INSERT INTO ${this.table} (user_id, token, expired_at)
         SELECT id, ?, ? FROM user WHERE id = ? AND password = ?`,
      )
      .run(token, expiredAt, userId, checkedPassword);
    return result.changes === 1 ? token : null;
  }

  /**
   * Signs the user in on one more device. Beyond the limit, the oldest app logins are signed out.
   * @param {number} userId
   * @param {() => boolean} isAllowed checked together with the insert, so that a password change in between counts
   * @returns {string | null} the token of the new login, or null if it isn't allowed
   */
  addAppLogin(userId, isAllowed) {
    const token = crypto.randomBytes(64).toString('hex');
    const expiredAt = moment().add(APP_LOGIN_DAYS, 'day').format('YYYY-MM-DD HH:mm:ss.sss');
    const add = db.transaction(() => {
      if (!isAllowed()) return null;
      db.prepare(`INSERT INTO ${this.table} (user_id, token, type, expired_at) VALUES (?, ?, 'app', ?)`).run(userId, token, expiredAt);
      // By expiry, because a login from before several were allowed kept its row, and so its id, at every new sign-in.
      db.prepare(
        `DELETE FROM ${this.table} WHERE id IN (
           SELECT id FROM ${this.table} WHERE user_id = ? AND type = 'app' ORDER BY expired_at DESC, id DESC LIMIT -1 OFFSET ?
         )`,
      ).run(userId, MAX_APP_LOGINS);
      return token;
    });
    return add.immediate();
  }

  /**
   * @param {string} token
   * @returns {boolean} whether the login still exists
   */
  exists(token) {
    return Boolean(db.prepare(`SELECT 1 FROM ${this.table} WHERE token = ?`).get(token));
  }
}

module.exports = new Login();
