const crypto = require('node:crypto');
const Module = require('node:module');
const path = require('node:path');
const Database = require('better-sqlite3');
const express = require('express');

const DB_PATH = path.join(process.cwd(), 'server/lib/db.js');
const verifier = 'ab'.repeat(32);
const state = 'cd'.repeat(24);
const challenge = crypto.createHash('sha256').update(verifier).digest('hex');
const PASSWORD = 'first-password';

let db;
let server;
let origin;
let Login;
let User;
let AppAuthCode;
let issueEmailCode;

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  const routes = loadServer();
  const { encryptPassword } = require('../../server/password');
  db.prepare('DELETE FROM user').run();
  const addUser = db.prepare('INSERT INTO user (id, name, email, password) VALUES (?, ?, ?, ?)');
  addUser.run(7, 'One', 'one@example.com', encryptPassword(PASSWORD));
  addUser.run(8, 'Two', 'two@example.com', encryptPassword(PASSWORD));

  const app = express();
  app.use(express.json(), (req, _res, next) => {
    req.cookies = {};
    next();
  });
  app.use('/api/user', routes.user);
  app.use('/api/login', routes.login);
  app.use('/api/password', routes.password);
  server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  origin = `http://127.0.0.1:${server.address().port}/api`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
});

it('keeps the first device signed in when a second one signs in, and signs each out alone', async () => {
  const web = await signInOnWebsite();
  const phone = await signInApp(web);
  const tablet = await signInApp(web);
  expect(phone).not.toBe(tablet);
  expect(await Promise.all([web, phone, tablet].map(account))).toEqual([7, 7, 7]);

  expect((await request('DELETE', '/login', { token: phone })).status).toBe(200);
  expect(await Promise.all([web, phone, tablet].map(account))).toEqual([7, null, 7]);
});

it('gives older apps, which ask for a token directly, a login of their own too', async () => {
  const web = await signInOnWebsite();
  const phone = await signInApp(web);
  const { token } = await (await request('POST', '/user/app-token', { token: web })).json();
  expect(token).not.toBe(phone);
  expect(await Promise.all([phone, token].map(account))).toEqual([7, 7]);
});

it('refuses to sign out without a login', async () => {
  expect((await request('DELETE', '/login')).status).toBe(400);
});

it('signs out the oldest app login above the limit, and neither the website nor another account', async () => {
  const web = await signInOnWebsite();
  const other = addAppLogin(8);
  const apps = Array.from({ length: 10 }, () => addAppLogin(7));
  expect(await Promise.all(apps.map(account))).toEqual(apps.map(() => 7));

  const newest = addAppLogin(7);
  expect(await Promise.all(apps.map(account))).toEqual([null, ...apps.slice(1).map(() => 7)]);
  expect(await Promise.all([newest, web, other].map(account))).toEqual([7, 7, 8]);
});

it('goes by the last sign-in, because an older row was used again for every sign-in', async () => {
  const apps = Array.from({ length: 10 }, () => addAppLogin(7));
  // The first row was renewed last, the second one has expired.
  db.prepare("UPDATE login SET expired_at = '2999-01-01 00:00:00.000' WHERE token = ?").run(apps[0]);
  db.prepare("UPDATE login SET expired_at = '2020-01-01 00:00:00.000' WHERE token = ?").run(apps[1]);
  addAppLogin(7);
  const kept = db.prepare('SELECT token FROM login ORDER BY id').pluck().all();
  expect(kept).toHaveLength(10);
  expect(kept).toContain(apps[0]);
  expect(kept).not.toContain(apps[1]);
});

it('ends every other login when the password is changed, and every one when it is reset', async () => {
  const web = await signInOnWebsite();
  const otherBrowser = await signInOnWebsite();
  const apps = [await signInApp(web), await signInApp(web)];
  const otherAccount = addAppLogin(8);
  const { code } = await (await request('POST', '/user/app-auth-code', { token: web, body: { state, challenge } })).json();

  const wrong = await request('PUT', '/password', { token: web, body: { oldPassword: 'wrong-password', password: 'second-password' } });
  expect(wrong.status).toBe(400);
  expect(await Promise.all([otherBrowser, ...apps].map(account))).toEqual([7, 7, 7]);

  const changed = await request('PUT', '/password', { token: web, body: { oldPassword: PASSWORD, password: 'second-password' } });
  expect(changed.status).toBe(200);
  expect(await Promise.all([web, otherBrowser, ...apps, otherAccount].map(account))).toEqual([7, null, null, null, 8]);
  expect((await request('POST', '/user/app-token/exchange', { body: { state, verifier, code } })).status).toBe(400);

  const app = await signInApp(web);
  const otp = await issueEmailCode('one@example.com', 'reset');
  const reset = await request('PUT', '/password/reset', { body: { email: 'one@example.com', otp, password: 'third-password' } });
  expect(reset.status).toBe(200);
  expect(await Promise.all([web, app, otherAccount].map(account))).toEqual([null, null, 8]);
});

it('lets a failed password change be repeated, because nothing of it was saved', async () => {
  const web = await signInOnWebsite();
  const phone = await signInApp(web);
  const change = () => request('PUT', '/password', { token: web, body: { oldPassword: PASSWORD, password: 'second-password' } });

  db.exec("CREATE TRIGGER fail BEFORE DELETE ON login BEGIN SELECT RAISE(ABORT, 'busy'); END");
  expect((await change()).status).toBe(500);
  expect(await account(phone)).toBe(7);
  db.exec('DROP TRIGGER fail');
  expect((await change()).status).toBe(200);
  expect(await Promise.all([web, phone].map(account))).toEqual([7, null]);
});

it('gives no app login if the password was changed since the sign-in was checked', async () => {
  const web = await signInOnWebsite();
  const otherBrowser = await signInOnWebsite();
  const { code } = await (await request('POST', '/user/app-auth-code', { token: otherBrowser, body: { state, challenge } })).json();
  const codeRow = db.prepare('SELECT id FROM app_auth_code WHERE code = ?').get(code);
  User.changePassword(7, 'second-password', web);

  expect(Login.addAppLogin(7, () => AppAuthCode.markUsed(codeRow.id))).toBeNull();
  expect(Login.addAppLogin(7, () => Login.exists(otherBrowser))).toBeNull();
  const values = { userId: 7, code: 'new', state, challenge, appVersionCode: null, expiredAt: '2999-01-01' };
  expect(AppAuthCode.addForLogin(otherBrowser, values)).toBe(false);
  expect(AppAuthCode.addForLogin(web, values)).toBe(true);
  expect(db.prepare("SELECT COUNT(*) FROM login WHERE type = 'app'").pluck().get()).toBe(0);
});

it('gives no website login if the password was changed since it was checked', () => {
  const checked = db.prepare('SELECT password FROM user WHERE id = 7').pluck().get();
  const token = Login.addWebLogin(7, checked);
  expect(db.prepare('SELECT user_id, type FROM login WHERE token = ?').get(token)).toEqual({ user_id: 7, type: 'web' });
  User.changePassword(7, 'second-password');
  expect(Login.addWebLogin(7, checked)).toBeNull();
  expect(db.prepare('SELECT COUNT(*) FROM login').pluck().get()).toBe(0);
});

it('finds the logins of an account by an index', () => {
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM login WHERE user_id = 7 AND type = 'app'").all();
  expect(plan[0].detail).toContain('idx_login_user');
});

function addAppLogin(userId) {
  return Login.addAppLogin(userId, () => true);
}

async function signInOnWebsite(email = 'one@example.com') {
  const { token } = await (await request('POST', '/login', { body: { email, password: PASSWORD } })).json();
  return token;
}

async function signInApp(webToken) {
  const { code } = await (await request('POST', '/user/app-auth-code', { token: webToken, body: { state, challenge } })).json();
  const { token } = await (await request('POST', '/user/app-token/exchange', { body: { state, verifier, code } })).json();
  return token;
}

async function account(token) {
  const response = await request('GET', '/login', { token });
  return response.ok ? (await response.json()).id : null;
}

function request(method, url, { token, body } = {}) {
  return fetch(`${origin}${url}`, {
    method,
    headers: { ...(body && { 'Content-Type': 'application/json' }), ...(token && { 'x-auth-token': token }) },
    body: body && JSON.stringify(body),
  });
}

/** Loads the real routes and entities, with a database in memory. */
function loadServer() {
  for (const file of Object.keys(require.cache)) {
    if (file.startsWith(path.join(process.cwd(), 'server'))) delete require.cache[file];
  }
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request.endsWith('/db') && Module._resolveFilename(request, parent) === DB_PATH) return db;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    Object.assign(process.env, { ADMIN_EMAIL: 'admin@example.com', ADMIN_NAME: 'Admin', ADMIN_PASSWORD: 'admin-password' });
    Login = require('../../server/entities/login');
    User = require('../../server/entities/user');
    AppAuthCode = require('../../server/entities/appAuthCode');
    ({ issueEmailCode } = require('../../server/lib/emailCode'));
    return {
      user: require('../../server/apis/user'),
      login: require('../../server/apis/login'),
      password: require('../../server/apis/password'),
    };
  } finally {
    Module._load = originalLoad;
  }
}
