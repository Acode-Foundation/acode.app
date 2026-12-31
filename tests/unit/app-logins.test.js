const crypto = require('node:crypto');
const Module = require('node:module');
const path = require('node:path');
const Database = require('better-sqlite3');
const express = require('express');

const { generateApiKey, hashApiKey } = require('../../server/lib/apiKey');

const DB_PATH = path.join(process.cwd(), 'server/lib/db.js');
const verifier = 'ab'.repeat(32);
const state = 'cd'.repeat(24);
const challenge = crypto.createHash('sha256').update(verifier).digest('hex');
const PASSWORD = 'first-password';
const OLD_HASH = '52348728fc25a287553404548ec049371b3b0de3f1581c88a6660d2249251fe0'; // SHA-256 of it
const { NO_PASSWORD, hashPassword } = require('../../server/password');

let db;
let server;
let origin;
let Login;
let User;
let AppAuthCode;
let issueEmailCode;
let passwords;

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  const routes = loadServer();
  db.prepare('DELETE FROM user').run();
  const addUser = db.prepare('INSERT INTO user (id, name, email, password) VALUES (?, ?, ?, ?)');
  addUser.run(7, 'One', 'one@example.com', OLD_HASH);
  addUser.run(8, 'Two', 'two@example.com', OLD_HASH);

  const app = express();
  app.use(express.json(), (req, _res, next) => {
    req.cookies = {};
    next();
  });
  app.use('/api/user', routes.user);
  app.use('/api/login', routes.login);
  app.use('/api/password', routes.password);
  app.use(routes.errorHandler);
  server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  origin = `http://127.0.0.1:${server.address().port}/api`;
});

afterEach(async () => {
  vi.restoreAllMocks();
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
  expect(await Promise.all([PASSWORD, 'second-password', 'third-password'].map(signInStatus))).toEqual([400, 400, 200]);
});

it('saves an old password in the new way at the first sign-in, and only that one', async () => {
  expect(savedPassword(7)).toBe(OLD_HASH);
  expect(await signInStatus('wrong-password')).toBe(400);
  expect(savedPassword(7)).toBe(OLD_HASH);

  expect(await signInStatus(PASSWORD)).toBe(200);
  const saved = savedPassword(7);
  expect(saved).toMatch(/^scrypt\$/);
  expect(savedPassword(8)).toBe(OLD_HASH);

  expect(await signInStatus(PASSWORD)).toBe(200);
  expect(await signInStatus('wrong-password')).toBe(400);
  expect(savedPassword(7)).toBe(saved);
});

it('lets two sign-ins at the same time in while the password is saved in the new way', async () => {
  expect(await Promise.all(Array.from({ length: 6 }, () => signInStatus(PASSWORD)))).toEqual(Array(6).fill(200));
  expect(await signInStatus(PASSWORD)).toBe(200);
});

it('checks again if the password was saved in the new way between the check and the login', async () => {
  const hash = await hashPassword(PASSWORD);
  vi.spyOn(Login, 'addWebLogin').mockImplementationOnce((...args) => {
    db.prepare('UPDATE user SET password = ? WHERE id = 7').run(hash);
    return Login.addWebLogin(...args);
  });
  expect(await signInStatus(PASSWORD)).toBe(200);
});

it('still signs in if the password can’t be saved in the new way', async () => {
  db.exec("CREATE TRIGGER fail BEFORE UPDATE ON user BEGIN SELECT RAISE(ABORT, 'busy'); END");
  expect(await signInStatus(PASSWORD)).toBe(200);
  expect(savedPassword(7)).toBe(OLD_HASH);
});

it('does not bring an old password back that was changed during a sign-in', async () => {
  const checked = savedPassword(7);
  const renewal = User.renewPasswordHash(7, PASSWORD, checked);
  db.prepare("UPDATE user SET password = 'changed' WHERE id = 7").run();
  await renewal;
  expect(savedPassword(7)).toBe('changed');
});

it.each([
  ['a reset ended the login', 'DELETE FROM login WHERE user_id = 7'],
  ['the password was changed', "UPDATE user SET password = 'changed' WHERE id = 7"],
])('refuses a password change if %s meanwhile', async (_name, sql) => {
  const token = await signInOnWebsite();
  const change = User.changePassword(7, 'password-of-a-thief', { token, password: savedPassword(7) });
  db.prepare(sql).run();
  const saved = savedPassword(7);
  expect(await change).toBe(false);
  expect(savedPassword(7)).toBe(saved);
});

it('refuses a reset if the account got another email meanwhile', async () => {
  const web = await signInOnWebsite();
  const saved = savedPassword(7);
  const reset = User.changePassword(7, 'password-of-a-thief', { email: 'one@example.com' });
  db.prepare("UPDATE user SET email = 'moved@example.com' WHERE id = 7").run();
  expect(await reset).toBe(false);
  expect(savedPassword(7)).toBe(saved);
  expect(await account(web)).toBe(7);
});

it('keeps only one of two password changes at the same time', async () => {
  const web = await signInOnWebsite();
  const change = (password) => request('PUT', '/password', { token: web, body: { oldPassword: PASSWORD, password } });
  const statuses = (await Promise.all(['second-password', 'third-password'].map(change))).map((response) => response.status);
  expect(statuses.toSorted()).toEqual([200, 409]);
  const signIns = await Promise.all(['second-password', 'third-password'].map(signInStatus));
  expect(signIns).toEqual(statuses.map((status) => (status === 200 ? 200 : 400)));
});

it('signs in with the password from the sign-up', async () => {
  const email = 'new@example.com';
  const otp = await issueEmailCode(email, 'signup');
  const created = await request('POST', '/user', { body: { name: 'New', email, password: PASSWORD, otp } });
  expect(created.status).toBe(200);
  expect(db.prepare('SELECT password FROM user WHERE email = ?').pluck().get(email)).toMatch(/^scrypt\$/);
  expect((await request('POST', '/login', { body: { email, password: PASSWORD } })).status).toBe(200);
});

it('keeps the code if the email gets an account while the password is hashed', async () => {
  const email = 'new@example.com';
  const otp = await issueEmailCode(email, 'signup');
  const signUp = request('POST', '/user', { body: { name: 'New', email, password: PASSWORD, otp } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  db.prepare("INSERT INTO user (name, email, password) VALUES ('Google', ?, 'none')").run(email);
  const response = await signUp;
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'User already exists' });
  expect(db.prepare('SELECT COUNT(*) FROM otp WHERE email = ?').pluck().get(email)).toBe(1);
});

it('lets the owner change the password while another login uses up its requests', async () => {
  const [web, stolenWeb] = [await signInOnWebsite(), await signInOnWebsite()];
  const stolenApp = await signInApp(stolenWeb);
  const change = (token, oldPassword) => request('PUT', '/password', { token, body: { oldPassword, password: 'second-password' } });
  for (const token of [stolenWeb, stolenApp]) {
    const statuses = (await Promise.all(Array.from({ length: 11 }, () => change(token, 'wrong-password')))).map((response) => response.status);
    expect(statuses.filter((status) => status === 429)).toHaveLength(1);
  }
  expect((await change(web, PASSWORD)).status).toBe(200);
  expect(await Promise.all([web, stolenWeb, stolenApp].map(account))).toEqual([7, null, null]);
});

it('does not pass a used-up limit on to the next login', async () => {
  const first = await signInOnWebsite();
  const change = (token, oldPassword) => request('PUT', '/password', { token, body: { oldPassword, password: 'second-password' } });
  for (let sent = 0; sent < 10; sent++) await change(first, '');
  expect((await change(first, PASSWORD)).status).toBe(429);
  const id = db.prepare('SELECT id FROM login WHERE token = ?').pluck();
  const usedId = id.get(first);
  db.prepare('DELETE FROM login WHERE token = ?').run(first);

  const next = await signInOnWebsite();
  expect(id.get(next)).toBe(usedId);
  expect((await change(next, PASSWORD)).status).toBe(200);
});

it('limits password changes by login, whatever key is sent along', async () => {
  const web = await signInOnWebsite();
  const guess = (_, index) =>
    fetch(`${origin}/password`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-auth-token': web, ...(index % 2 && { Authorization: 'Bearer made-up' }) },
      body: JSON.stringify({ oldPassword: 'wrong-password', password: 'second-password' }),
    });
  const statuses = (await Promise.all(Array.from({ length: 12 }, guess))).map((response) => response.status);
  expect(statuses.filter((status) => status === 429)).toHaveLength(2);
});

it('limits sign-ins with the right password too', async () => {
  // All at once, which must not count as failed ones.
  const statuses = await Promise.all(Array.from({ length: 104 }, () => signInStatus(PASSWORD)));
  expect(statuses.filter((status) => status === 200)).toHaveLength(100);
  expect(statuses.filter((status) => status === 429)).toHaveLength(4);
}, 60_000);

it('allows ten wrong passwords, also at once or with the key of another account', async () => {
  await signInStatus(PASSWORD);
  const statuses = await Promise.all(Array.from({ length: 25 }, () => signInStatus('wrong-password')));
  expect(statuses.filter((status) => status === 400)).toHaveLength(10);
  expect(statuses.filter((status) => status === 429)).toHaveLength(15);

  const refused = await request('POST', '/login', { body: { email: 'two@example.com', password: PASSWORD } });
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(800);
  expect(await refused.json()).toEqual({ error: 'Too many requests, please try again later.' });

  const key = generateApiKey();
  db.prepare(
    `INSERT INTO api_key (user_id, name, token_hash, token_prefix, scopes, plugin_ids, created_at, expires_at)
     VALUES (8, 'Key', ?, 'acode', '[]', '[]', '2026-01-01', '2999-01-01T00:00:00.000Z')`,
  ).run(hashApiKey(key));
  const withKey = await fetch(`${origin}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ email: 'one@example.com', password: 'wrong-password' }),
  });
  expect(withKey.status).toBe(429);
});

it('lets right passwords in after failed ones, and forgets those after 15 minutes', async () => {
  for (let sent = 0; sent < 8; sent++) expect(await signInStatus('wrong-password')).toBe(400);
  expect(await Promise.all(Array.from({ length: 5 }, () => signInStatus(PASSWORD)))).toEqual(Array(5).fill(200));
  expect(await Promise.all(Array.from({ length: 3 }, () => signInStatus('wrong-password')))).toEqual(expect.arrayContaining([400, 400, 429]));
  expect(await signInStatus(PASSWORD)).toBe(429);

  const now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now + 15 * 60 * 1000 + 1000);
  expect(await signInStatus(PASSWORD)).toBe(200);
});

it('refuses at once while too many passwords are waiting, which costs nobody a try or a code', async () => {
  const web = await signInOnWebsite();
  const saved = savedPassword(7);
  const codes = { one: await issueEmailCode('one@example.com', 'reset'), new: await issueEmailCode('new@example.com', 'signup') };
  const reset = () => request('PUT', '/password/reset', { body: { email: 'one@example.com', otp: codes.one, password: 'third-password' } });
  const signUp = () => request('POST', '/user', { body: { name: 'New', email: 'new@example.com', password: PASSWORD, otp: codes.new } });
  const signIn = (email, password) => request('POST', '/login', { body: { email, password } });
  const change = () => request('PUT', '/password', { token: web, body: { oldPassword: PASSWORD, password: 'second-password' } });

  const finish = fillQueue();
  // Also without an account and with an old hash, because all of them need a hash.
  const emails = Array.from({ length: 12 }, (_, index) => ['one@example.com', 'two@example.com', 'nobody@example.com'][index % 3]);
  const refused = await Promise.all([...emails.map((email) => signIn(email, 'wrong-password')), reset(), signUp(), change()]);
  const oldHash = await signIn('two@example.com', PASSWORD);
  expect(passwords.isBusy()).toBe(true);
  expect(refused.map((response) => response.status)).toEqual(Array(15).fill(503));
  expect(refused[0].headers.get('Retry-After')).toBe('5');
  expect(await refused[0].json()).toEqual({ error: 'The server is busy. Please try again in a moment.' });
  // Its check is quick, and it is saved in the new way another time.
  expect(oldHash.status).toBe(200);
  expect([savedPassword(7), savedPassword(8)]).toEqual([saved, OLD_HASH]);

  await finish;
  expect((await signIn('one@example.com', 'wrong-password')).status).toBe(400);
  expect((await signUp()).status).toBe(200);
  expect((await change()).status).toBe(200);
  expect((await reset()).status).toBe(200);
}, 30_000);

it('does not count sign-ins whose browser left, and keeps no place for them', async () => {
  await signInStatus(PASSWORD);
  const leave = () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    return fetch(`${origin}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'one@example.com', password: PASSWORD }),
      signal: controller.signal,
    }).catch(() => 'left');
  };
  expect(await Promise.all(Array.from({ length: 25 }, leave))).toEqual(Array(25).fill('left'));
  expect(await Promise.all(Array.from({ length: 12 }, () => signInStatus(PASSWORD)))).toEqual(Array(12).fill(200));
}, 20_000);

it.each([{ a: 1 }, ['one@example.com'], true])('refuses %j as an email', async (email) => {
  expect((await request('POST', '/login', { body: { email, password: PASSWORD } })).status).toBe(400);
});

it('answers a sign-in that fails with an error that the page can show', async () => {
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON login BEGIN SELECT RAISE(ABORT, 'busy'); END");
  const response = await request('POST', '/login', { body: { email: 'one@example.com', password: PASSWORD } });
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'Unable to sign in. Please try again.' });
});

it('gives an account without a password one by a reset, and no sign-in before', async () => {
  db.prepare('UPDATE user SET password = ? WHERE id = 7').run(NO_PASSWORD);
  expect(await Promise.all([NO_PASSWORD, PASSWORD].map(signInStatus))).toEqual([400, 400]);
  const otp = await issueEmailCode('one@example.com', 'reset');
  await request('PUT', '/password/reset', { body: { email: 'one@example.com', otp, password: 'third-password' } });
  expect(await signInStatus('third-password')).toBe(200);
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
  await User.changePassword(7, 'second-password', { token: web, password: savedPassword(7) });

  expect(Login.addAppLogin(7, () => AppAuthCode.markUsed(codeRow.id))).toBeNull();
  expect(Login.addAppLogin(7, () => Login.exists(otherBrowser))).toBeNull();
  const values = { userId: 7, code: 'new', state, challenge, appVersionCode: null, expiredAt: '2999-01-01' };
  expect(AppAuthCode.addForLogin(otherBrowser, values)).toBe(false);
  expect(AppAuthCode.addForLogin(web, values)).toBe(true);
  expect(db.prepare("SELECT COUNT(*) FROM login WHERE type = 'app'").pluck().get()).toBe(0);
});

it('gives no website login if the password was changed since it was checked', async () => {
  const checked = db.prepare('SELECT password FROM user WHERE id = 7').pluck().get();
  const token = Login.addWebLogin(7, checked);
  expect(db.prepare('SELECT user_id, type FROM login WHERE token = ?').get(token)).toEqual({ user_id: 7, type: 'web' });
  await User.changePassword(7, 'second-password', { email: 'one@example.com' });
  expect(Login.addWebLogin(7, checked)).toBeNull();
  expect(db.prepare('SELECT COUNT(*) FROM login').pluck().get()).toBe(0);
});

it('finds the logins of an account by an index', () => {
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM login WHERE user_id = 7 AND type = 'app'").all();
  expect(plan[0].detail).toContain('idx_login_user');
});

/** Two slow hashes keep both places for a while, and quick ones fill the queue behind them. */
function fillQueue() {
  const check = (cost) => passwords.comparePassword('any-password', `scrypt$${cost}$c2FsdA$${'A'.repeat(43)}`);
  return Promise.all([...Array.from({ length: 2 }, () => check('16384$8$150')), ...Array.from({ length: 50 }, () => check('1024$8$1'))]);
}

function savedPassword(userId) {
  return db.prepare('SELECT password FROM user WHERE id = ?').pluck().get(userId);
}

async function signInStatus(password) {
  return (await request('POST', '/login', { body: { email: 'one@example.com', password } })).status;
}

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
    // The copy that the routes use, because its queue is in memory.
    passwords = require('../../server/password');
    return {
      errorHandler: require('../../server/lib/errorHandler'),
      user: require('../../server/apis/user'),
      login: require('../../server/apis/login'),
      password: require('../../server/apis/password'),
    };
  } finally {
    Module._load = originalLoad;
  }
}
