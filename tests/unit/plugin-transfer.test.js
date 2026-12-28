import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import { Router } from 'express';
import JSZip from 'jszip';
import moment from 'moment';
import * as apiKeyLib from '../../server/lib/apiKey';
import escapeHtml from '../../server/lib/escapeHtml';
import * as googlePurchaseLib from '../../server/lib/googlePurchase';
import * as pluginSearch from '../../server/lib/pluginSearch';
import * as repositoryUrl from '../../shared/repositoryUrl';
import loadNotifyByEmail from './fixtures/loadNotifyByEmail';
import createLocalLock from './fixtures/localLock.cjs';

const filename = path.resolve(import.meta.dirname, '../../server/apis/plugin.js');
const source = fs.readFileSync(filename, 'utf8');
const OWNER = { id: 1, name: 'Owner', email: 'owner@example.com' };
let db;
let helpers;
let sendEmail;
const routerLog = { warn() {}, error() {} };
// Runs once, right after the next plugin read: lets a test complete a transfer between a route's owner check and its write.
let afterPluginGet = null;
let holds;
let earningsRunning;
let orders;
let router;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`CREATE TABLE user (id INTEGER PRIMARY KEY, name TEXT, email TEXT, role TEXT DEFAULT 'user');
    CREATE TABLE plugin (id TEXT PRIMARY KEY, name TEXT, user_id INTEGER, status INTEGER, created_at TEXT, version TEXT DEFAULT '1.0.0', supported_editor TEXT);
    CREATE TABLE plugin_scan (id INTEGER PRIMARY KEY, plugin_id TEXT, status TEXT);
    CREATE TABLE plugin_transfer (
      id INTEGER PRIMARY KEY, plugin_id TEXT, plugin_name TEXT, from_user_id INTEGER, to_user_id INTEGER, agreement_version TEXT,
      created_at TIMESTAMP DEFAULT (current_timestamp)
    );
    CREATE TABLE plugin_transfer_request (
      id INTEGER PRIMARY KEY, plugin_id TEXT NOT NULL, plugin_name TEXT, from_user_id INTEGER NOT NULL, to_user_id INTEGER NOT NULL,
      agreement_version TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMP DEFAULT (current_timestamp),
      expires_at TIMESTAMP NOT NULL, responded_at TIMESTAMP
    );
    CREATE UNIQUE INDEX idx_pending ON plugin_transfer_request (plugin_id) WHERE status = 'pending';
    INSERT INTO user (id, name, email, role) VALUES
      (1, 'Owner', 'owner@example.com', 'user'),
      (2, 'Recipient', 'Recipient@Example.com', 'user'),
      (3, 'Other', 'other@example.com', 'user'),
      (4, 'Gone', 'gone@example.com', 'deleted');
    INSERT INTO plugin (id, name, user_id, status) VALUES ('acode.test', 'Test <Plugin>', 1, 1), ('acode.gone', 'Gone', 1, 3), ('acode.other', 'Other', 3, 1);`);

  sendEmail = vi.fn().mockResolvedValue();
  holds = {};
  earningsRunning = false;
  helpers = {
    getLoggedInUser: vi.fn().mockResolvedValue(null),
    getWebLoggedInUser: vi.fn().mockResolvedValue({ ...OWNER }),
    getPluginSKU: vi.fn((id) => `plugin_${id}`),
    detectUserCurrency: () => ({ code: 'USD' }),
    formatAmount: (amount) => amount.toFixed(2),
  };
  orders = {
    PLUGIN_ID: 'plugin_id',
    CREATED_AT: 'created_at',
    minColumns: ['order_id'],
    get: vi.fn(async () => []),
  };
  const passThrough = (_req, _res, next) => next();
  const dependencies = {
    'node:crypto': {},
    'node:fs': { promises: { writeFile: vi.fn() } },
    'node:path': path,
    jszip: JSZip,
    moment,
    express: { Router },
    googleapis: { google: { androidpublisher: () => ({}) } },
    '../entities/plugin': {
      ID: 'id',
      STATUS_APPROVED: 1,
      STATUS_DELETED: 3,
      // Only what the order history and hard delete read.
      get: async (...args) => {
        const [, id] = args.at(-1);
        const rows = db.prepare('SELECT * FROM plugin WHERE id = ?').all(id);
        const hook = afterPluginGet;
        afterPluginGet = null;
        hook?.();
        return rows;
      },
      deletePermanently: async ([, id]) => db.prepare('DELETE FROM plugin WHERE id = ?').run(id),
    },
    '../entities/user': {},
    '../entities/purchaseOrder': orders,
    '../entities/download': {},
    '../entities/pluginScan': {
      PLUGIN_ID: 'plugin_id',
      STATUS_PENDING: 'pending',
      STATUS_APPROVING: 'approving',
      STATUS_PUBLISHING: 'publishing',
      delete: async () => {},
    },
    '../entities/pluginTransfer': { AGREEMENT_VERSION_CURRENT: '2026-12-02' },
    '../entities/pluginTransferRequest': {
      STATUS_PENDING: 'pending',
      STATUS_ACCEPTED: 'accepted',
      STATUS_DECLINED: 'declined',
      STATUS_CANCELLED: 'cancelled',
      STATUS_EXPIRED: 'expired',
      EXPIRES_IN: '+7 days',
      EXPIRES_IN_DAYS: 7,
      DAILY_LIMIT: 5,
      DECLINE_COOLDOWN: '-7 days',
    },
    '../entities/pluginTransferRefusal': loadRefusals(),
    '../entities/apiKey': {},
    '../entities/developerStatus': {
      suspension: () => null,
      pendingLimit: () => null,
      transferRefusal: () => null,
      unreviewedChange: () => null,
      current: () => ({ status: 'normal' }),
      NORMAL: 'normal',
      LIMITED: 'limited',
    },
    '../badWords.json': [],
    '../lib/helpers': helpers,
    '../lib/apiKeyAuth': { getApiKeyAuth: async () => null },
    '../lib/apiKey': apiKeyLib,
    '../lib/razorpay': () => ({}),
    '../lib/sendEmail': sendEmail,
    '../lib/escapeHtml': escapeHtml,
    '../lib/notifyByEmail': loadNotifyByEmail(sendEmail),
    '../lib/exchangeRates': {},
    '../lib/googlePurchase': googlePurchaseLib,
    '../lib/checkGooglePurchaseAccounting': vi.fn(),
    '../lib/modeRegex': {},
    '../lib/pluginScanner': { fileInDir: (dir, name) => path.join(dir, name) },
    '../lib/processLock': { createProcessLock: createLocalLock },
    '../lib/log': () => routerLog,
    '../lib/db': db,
    '../lib/earningsReview': { list: async (userId) => holds[userId] || [] },
    '../lib/updateEarnings': {
      isRunning() {
        // Outside a transaction, a run in another worker could start right after the answer.
        expect(db.inTransaction).toBe(true);
        return earningsRunning;
      },
    },
    '../lib/pluginOwnership': loadOwnership(),
    '../lib/pluginLicense': { LICENSES: [], normalizeLicense: (license) => license },
    '../lib/pluginSearch': pluginSearch,
    '../../shared/repositoryUrl': repositoryUrl,
    '../lib/rateLimits': {
      pluginUploadLimiter: passThrough,
      pluginAdminLimiter: passThrough,
      pluginScanReadLimiter: passThrough,
      pluginTransferLimiter: passThrough,
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(
    source,
    {
      module,
      URL,
      __dirname: path.dirname(filename),
      process: { env: { HOST: 'https://acode.app' } },
      require(name) {
        if (!(name in dependencies)) throw new Error(`Unmocked dependency: ${name}`);
        return dependencies[name];
      },
    },
    { filename },
  );
  router = module.exports;
});

afterEach(() => db.close());

// The real entity, with its table created in the test database.
function loadRefusals() {
  const module = { exports: {} };
  const file = path.resolve(import.meta.dirname, '../../server/entities/pluginTransferRefusal.js');
  class Entity {
    constructor(table) {
      db.exec(table);
    }
  }
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module,
    require: (name) => ({ './entity': Entity, '../lib/db': db })[name],
  });
  return module.exports;
}

function loadOwnership() {
  const module = { exports: {} };
  const ownershipFile = path.resolve(import.meta.dirname, '../../server/lib/pluginOwnership.js');
  vm.runInNewContext(fs.readFileSync(ownershipFile, 'utf8'), {
    module,
    require: (name) => ({ './db': db, '../entities/pluginTransfer': {} })[name],
  });
  return module.exports;
}

async function call(routePath, method, { params = {}, body = {}, query = {}, files } = {}) {
  const req = { params, query, headers: {}, body, files, ip: '127.0.0.1' };
  const res = { statusCode: 200, send: vi.fn(), set: vi.fn(), vary: vi.fn() };
  res.status = vi.fn((code) => {
    res.statusCode = code;
    return res;
  });
  const route = router.stack.find((layer) => layer.route?.path === routePath && layer.route.methods[method]).route;
  // The last handler, after the rate limiter.
  await route.stack.at(-1).handle(req, res);
  return res;
}

const transfer = (body = { email: 'recipient@example.com', agreed: true }, id = 'acode.test') =>
  call('/:id/transfer', 'post', { params: { id }, body });
const respond = (requestId, action) => call('/transfer-requests/:requestId/:action', 'post', { params: { requestId: String(requestId), action } });
const list = () => call('/transfer-requests', 'get');
const as = (user) => helpers.getWebLoggedInUser.mockResolvedValue(user);
const RECIPIENT = { id: 2, name: 'Recipient', email: 'Recipient@Example.com' };
const OTHER = { id: 3, name: 'Other', email: 'other@example.com' };

const owner = (id = 'acode.test') => db.prepare('SELECT user_id FROM plugin WHERE id = ?').get(id).user_id;
const records = () => db.prepare('SELECT plugin_id, plugin_name, from_user_id, to_user_id, agreement_version FROM plugin_transfer').all();
const requests = () => db.prepare('SELECT id, plugin_id, from_user_id, to_user_id, status FROM plugin_transfer_request ORDER BY id').all();
const subjects = () => sendEmail.mock.calls.map(([email, , subject]) => [email, subject]);

async function sendRequest() {
  const res = await transfer();
  expect(res.statusCode).toBe(200);
  sendEmail.mockClear();
  return res.send.mock.calls[0][0].requestId;
}

describe('plugin transfer request', () => {
  it('asks the new owner without moving the plugin, and emails both accounts', async () => {
    const res = await transfer({ email: '  RECIPIENT@example.com ', agreed: true });

    expect(res.statusCode).toBe(200);
    expect(res.send).toHaveBeenCalledWith({ message: 'Transfer request sent', requestId: 1 });
    expect(owner()).toBe(1);
    expect(records()).toEqual([]);
    expect(requests()).toEqual([{ id: 1, plugin_id: 'acode.test', from_user_id: 1, to_user_id: 2, status: 'pending' }]);
    expect(subjects()).toEqual([
      ['owner@example.com', 'Plugin transfer request sent'],
      ['Recipient@Example.com', 'Accept a plugin transfer'],
    ]);
    // The recipient's email links to the request on their profile, and the plugin name is escaped.
    expect(sendEmail.mock.calls[1][3]).toContain("href='https://acode.app/profile?transfer=1'");
    expect(sendEmail.mock.calls[1][3]).toContain('Test &lt;Plugin&gt;');
  });

  it('logs a failed email by its subject, without the address', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Providers often quote the recipient in the error text.
    sendEmail.mockRejectedValueOnce(
      Object.assign(new Error('550 <owner@example.com>: mailbox unavailable'), { code: 'EENVELOPE', responseCode: 550 }),
    );
    expect((await transfer()).statusCode).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(error).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Email not sent  subject="Plugin transfer request sent" error="EENVELOPE 550"'),
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain('@example.com');
    error.mockRestore();
  });

  it('requires a signed-in user', async () => {
    as(null);
    expect((await transfer()).statusCode).toBe(401);
    expect(requests()).toEqual([]);
  });

  it.each([
    ['the agreement is not accepted', { email: 'recipient@example.com' }],
    ['the agreement is accepted with a non-boolean', { email: 'recipient@example.com', agreed: 'true' }],
    ['no email is given', { email: '   ', agreed: true }],
  ])('refuses when %s', async (_case, body) => {
    expect((await transfer(body)).statusCode).toBe(400);
    expect(requests()).toEqual([]);
  });

  it.each([
    ['someone else owns', 'acode.other'],
    ['is deleted', 'acode.gone'],
    ['does not exist', 'acode.missing'],
  ])('answers not found for a plugin that %s', async (_case, id) => {
    expect((await transfer(undefined, id)).statusCode).toBe(404);
    expect(requests()).toEqual([]);
  });

  it.each([
    ['an unknown address', 'nobody@example.com'],
    ['a deleted account', 'gone@example.com'],
    ['the owner', 'owner@example.com'],
  ])('refuses %s with the same message, so accounts cannot be discovered', async (_case, email) => {
    const res = await transfer({ email, agreed: true });
    expect(res.statusCode).toBe(400);
    expect(res.send.mock.calls[0][0].error).toMatch(/cannot be transferred to that email address/);
    expect(requests()).toEqual([]);
  });

  it.each(['pending', 'approving', 'publishing'])('waits while an update is %s', async (status) => {
    db.prepare('INSERT INTO plugin_scan (plugin_id, status) VALUES (?, ?)').run('acode.test', status);
    const res = await transfer();
    expect(res.statusCode).toBe(409);
    expect(res.send.mock.calls[0][0].error).toMatch(/update waiting for review/);
    expect(requests()).toEqual([]);
  });

  it('refuses while the owner has earnings under review', async () => {
    holds[1] = [{ year: 2026, month: 10, code: 'INVALID_GOOGLE_REPORT' }];
    const res = await transfer();
    expect(res.statusCode).toBe(409);
    expect(res.send.mock.calls[0][0].error).toMatch(/earnings are under review/);
    expect(requests()).toEqual([]);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('allows only one waiting request per plugin', async () => {
    await sendRequest();
    const res = await transfer({ email: 'other@example.com', agreed: true });
    expect(res.statusCode).toBe(409);
    expect(res.send.mock.calls[0][0].error).toMatch(/already has a transfer request waiting/);
    expect(requests()).toHaveLength(1);
  });

  it('allows a new request once the old one expired', async () => {
    await sendRequest();
    db.prepare("UPDATE plugin_transfer_request SET expires_at = datetime('now', '-1 minute')").run();
    expect((await transfer({ email: 'other@example.com', agreed: true })).statusCode).toBe(200);
    expect(requests().map(({ status, to_user_id: to }) => [status, to])).toEqual([
      ['expired', 2],
      ['pending', 3],
    ]);
  });
});

describe('plugin transfer requests to unknown addresses', () => {
  const unknown = { email: 'nobody@example.com', agreed: true };
  const answers = async () => {
    const known = await transfer();
    const missing = await transfer(unknown);
    return [
      [known.statusCode, known.send.mock.calls[0][0].error],
      [missing.statusCode, missing.send.mock.calls[0][0].error],
    ];
  };

  it.each([
    [
      'the daily limit is reached',
      () => {
        const insert = db.prepare(
          "INSERT INTO plugin_transfer_request (plugin_id, from_user_id, to_user_id, agreement_version, status, expires_at) VALUES ('acode.old', 1, 3, 'v', 'cancelled', datetime('now', '+7 days'))",
        );
        for (let i = 0; i < 5; i += 1) insert.run();
      },
    ],
    [
      'a request is already waiting',
      () =>
        db
          .prepare(
            "INSERT INTO plugin_transfer_request (plugin_id, from_user_id, to_user_id, agreement_version, expires_at) VALUES ('acode.test', 1, 3, 'v', datetime('now', '+7 days'))",
          )
          .run(),
    ],
    ['an update is waiting for review', () => db.prepare("INSERT INTO plugin_scan (plugin_id, status) VALUES ('acode.test', 'pending')").run()],
    [
      'the owner has earnings under review',
      () => {
        holds[1] = [{ year: 2026, month: 10, code: 'INVALID_GOOGLE_REPORT' }];
      },
    ],
  ])('answers the same for registered and unknown addresses when %s', async (_case, block) => {
    block();
    const [known, missing] = await answers();
    expect(missing).toEqual(known);
    expect(known[0]).not.toBe(400);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe('refused transfer addresses', () => {
  const unknown = { email: 'nobody@example.com', agreed: true };
  const refusals = () => db.prepare('SELECT COUNT(*) AS count FROM plugin_transfer_refusal').get().count;

  it('counts only addresses that cannot receive a transfer', async () => {
    expect((await transfer({ email: 'nobody@example.com' })).statusCode).toBe(400);
    expect((await transfer({ agreed: true })).statusCode).toBe(400);
    expect(refusals()).toBe(0);
    expect((await transfer(unknown)).statusCode).toBe(400);
    expect((await transfer({ email: 'owner@example.com', agreed: true })).statusCode).toBe(400);
    expect(refusals()).toBe(2);
  });

  it('stops after 10 in a day, for every address, and says how long to wait', async () => {
    for (let i = 0; i < 10; i += 1) expect((await transfer(unknown)).statusCode).toBe(400);
    for (const body of [unknown, { email: 'recipient@example.com', agreed: true }]) {
      const res = await transfer(body);
      expect(res.statusCode).toBe(429);
      expect(res.send.mock.calls[0][0].error).toMatch(/try again in about 24 hours/);
    }
    expect(requests()).toEqual([]);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('allows another address once the oldest refusal is a day old', async () => {
    for (let i = 0; i < 10; i += 1) await transfer(unknown);
    db.prepare("UPDATE plugin_transfer_refusal SET created_at = datetime('now', '-25 hours') WHERE id = 1").run();
    expect((await transfer()).statusCode).toBe(200);
  });
});

describe('plugin transfer request limits', () => {
  const insertRequest = (status, toUserId = 3, extra = '') =>
    db
      .prepare(
        `INSERT INTO plugin_transfer_request (plugin_id, from_user_id, to_user_id, agreement_version, status, expires_at${extra ? ', responded_at' : ''})
         VALUES ('acode.old', 1, ?, 'v', ?, datetime('now', '+7 days')${extra ? `, ${extra}` : ''})`,
      )
      .run(toUserId, status);

  it('caps the requests an owner sends in a day, cancelled ones included', async () => {
    for (let i = 0; i < 5; i += 1) insertRequest('cancelled');
    const res = await transfer();
    expect(res.statusCode).toBe(429);
    expect(res.send.mock.calls[0][0].error).toMatch(/up to 5 transfer requests in 24 hours/);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('does not count requests older than a day', async () => {
    for (let i = 0; i < 5; i += 1) insertRequest('cancelled');
    db.prepare("UPDATE plugin_transfer_request SET created_at = datetime('now', '-2 days')").run();
    expect((await transfer()).statusCode).toBe(200);
  });

  it('waits a week before asking an account that declined again', async () => {
    insertRequest('declined', 2, "datetime('now', '-1 day')");
    db.prepare("UPDATE plugin_transfer_request SET created_at = datetime('now', '-2 days')").run();
    const res = await transfer();
    expect(res.statusCode).toBe(429);
    expect(res.send.mock.calls[0][0].error).toMatch(/recently declined/);
    // Other accounts can still be asked.
    expect((await transfer({ email: 'other@example.com', agreed: true })).statusCode).toBe(200);
  });

  it('allows asking again after the cooldown', async () => {
    insertRequest('declined', 2, "datetime('now', '-8 days')");
    db.prepare("UPDATE plugin_transfer_request SET created_at = datetime('now', '-9 days')").run();
    expect((await transfer()).statusCode).toBe(200);
  });
});

describe('answering a plugin transfer request', () => {
  it('moves the plugin when the new owner accepts, records it and emails both accounts', async () => {
    const id = await sendRequest();
    as(RECIPIENT);
    const res = await respond(id, 'accept');

    expect(res.statusCode).toBe(200);
    expect(res.send).toHaveBeenCalledWith({ message: 'Plugin transferred successfully', pluginId: 'acode.test' });
    expect(owner()).toBe(2);
    expect(records()).toEqual([
      { plugin_id: 'acode.test', plugin_name: 'Test <Plugin>', from_user_id: 1, to_user_id: 2, agreement_version: '2026-12-02' },
    ]);
    expect(requests()[0].status).toBe('accepted');
    expect(subjects()).toEqual([
      ['owner@example.com', 'Plugin transfer complete'],
      ['Recipient@Example.com', 'Plugin transfer complete'],
    ]);
  });

  it('records the name the plugin has when it moves', async () => {
    const id = await sendRequest();
    db.prepare("UPDATE plugin SET name = 'Renamed' WHERE id = 'acode.test'").run();
    as(RECIPIENT);
    expect((await respond(id, 'accept')).statusCode).toBe(200);
    expect(records()[0].plugin_name).toBe('Renamed');
    expect(sendEmail.mock.calls.every(([, , , html]) => html.includes('Renamed'))).toBe(true);
  });

  it('lets only the new owner accept or decline', async () => {
    const id = await sendRequest();
    for (const user of [OWNER, OTHER]) {
      as(user);
      expect((await respond(id, 'accept')).statusCode).toBe(404);
      expect((await respond(id, 'decline')).statusCode).toBe(404);
    }
    expect(owner()).toBe(1);
    expect(requests()[0].status).toBe('pending');
  });

  it('lets only the sender cancel', async () => {
    const id = await sendRequest();
    as(RECIPIENT);
    expect((await respond(id, 'cancel')).statusCode).toBe(404);
    as(OWNER);
    expect((await respond(id, 'cancel')).statusCode).toBe(200);
    expect(requests()[0].status).toBe('cancelled');
    expect(subjects()).toEqual([['Recipient@Example.com', 'Plugin transfer cancelled']]);
    as(RECIPIENT);
    expect((await respond(id, 'accept')).statusCode).toBe(404);
    expect(owner()).toBe(1);
  });

  it('keeps the plugin with the owner when the new owner declines', async () => {
    const id = await sendRequest();
    as(RECIPIENT);
    expect((await respond(id, 'decline')).statusCode).toBe(200);
    expect(owner()).toBe(1);
    expect(requests()[0].status).toBe('declined');
    expect(subjects()).toEqual([['owner@example.com', 'Plugin transfer declined']]);
  });

  it('cannot accept an expired request', async () => {
    const id = await sendRequest();
    db.prepare("UPDATE plugin_transfer_request SET expires_at = datetime('now', '-1 minute')").run();
    as(RECIPIENT);
    expect((await respond(id, 'accept')).statusCode).toBe(404);
    expect(owner()).toBe(1);
  });

  it('waits while the old owner has an update in review', async () => {
    const id = await sendRequest();
    db.prepare("INSERT INTO plugin_scan (plugin_id, status) VALUES ('acode.test', 'pending')").run();
    as(RECIPIENT);
    const res = await respond(id, 'accept');
    expect(res.statusCode).toBe(409);
    expect(res.send.mock.calls[0][0].error).toMatch(/update waiting for review/);
    expect(owner()).toBe(1);
    expect(requests()[0].status).toBe('pending');
  });

  it.each([
    [
      'the old owner has earnings under review',
      () => (holds[1] = [{ year: 2026, month: 10, code: 'INVALID_GOOGLE_REPORT' }]),
      /earnings under review/,
    ],
    ['monthly earnings are being calculated', () => (earningsRunning = true), /being calculated/],
  ])('waits while %s', async (_case, change, message) => {
    const id = await sendRequest();
    change();
    as(RECIPIENT);
    const res = await respond(id, 'accept');
    expect(res.statusCode).toBe(409);
    expect(res.send.mock.calls[0][0].error).toMatch(message);
    expect(owner()).toBe(1);
    expect(records()).toEqual([]);
    expect(requests()[0].status).toBe('pending');
  });

  it.each([
    ['the plugin was deleted', "UPDATE plugin SET status = 3 WHERE id = 'acode.test'"],
    ['the sender deleted their account', "UPDATE user SET role = 'deleted' WHERE id = 1"],
  ])('closes the request when %s', async (_case, change) => {
    const id = await sendRequest();
    db.prepare(change).run();
    as(RECIPIENT);
    expect((await respond(id, 'accept')).statusCode).toBe(409);
    expect(owner()).toBe(1);
    expect(records()).toEqual([]);
    expect(requests()[0].status).toBe('cancelled');
  });

  it('moves the plugin only once when the new owner accepts twice at once', async () => {
    const id = await sendRequest();
    as(RECIPIENT);
    const results = await Promise.all([respond(id, 'accept'), respond(id, 'accept')]);
    expect(results.map((res) => res.statusCode).sort()).toEqual([200, 409]);
    expect(records()).toHaveLength(1);
  });

  it.each([
    ['an unknown action', 1, 'approve'],
    ['a malformed id', 'abc', 'accept'],
  ])('answers not found for %s', async (_case, id, action) => {
    as(RECIPIENT);
    expect((await respond(id, action)).statusCode).toBe(404);
  });
});

describe('listing plugin transfer requests', () => {
  it('shows the new owner what to answer and the sender what is waiting', async () => {
    await sendRequest();
    as(RECIPIENT);
    const incoming = (await list()).send.mock.calls[0][0];
    expect(incoming.outgoing).toEqual([]);
    expect(incoming.incoming).toMatchObject([{ id: 1, plugin_id: 'acode.test', plugin_name: 'Test <Plugin>', from_name: 'Owner' }]);
    // Never the sender's email.
    expect(incoming.incoming[0]).not.toHaveProperty('from_email');

    as(OWNER);
    const outgoing = (await list()).send.mock.calls[0][0];
    expect(outgoing.incoming).toEqual([]);
    expect(outgoing.outgoing).toMatchObject([{ id: 1, to_name: 'Recipient', to_email: 'Recipient@Example.com' }]);
  });

  it('hides answered and expired requests', async () => {
    const id = await sendRequest();
    db.prepare("UPDATE plugin_transfer_request SET expires_at = datetime('now', '-1 minute')").run();
    as(RECIPIENT);
    expect((await list()).send.mock.calls[0][0].incoming).toEqual([]);
    db.prepare("UPDATE plugin_transfer_request SET expires_at = datetime('now', '+1 day'), status = 'declined' WHERE id = ?").run(id);
    expect((await list()).send.mock.calls[0][0].incoming).toEqual([]);
  });

  it.each([
    ['the plugin was deleted', "UPDATE plugin SET status = 3 WHERE id = 'acode.test'"],
    ['the sender deleted their account', "UPDATE user SET role = 'deleted' WHERE id = 1"],
    ['the plugin changed owner', "UPDATE plugin SET user_id = 3 WHERE id = 'acode.test'"],
  ])('hides requests that can no longer be accepted because %s', async (_case, change) => {
    await sendRequest();
    db.prepare(change).run();
    as(RECIPIENT);
    expect((await list()).send.mock.calls[0][0].incoming).toEqual([]);
    as(OWNER);
    expect((await list()).send.mock.calls[0][0].outgoing).toEqual([]);
  });

  it('requires a signed-in user', async () => {
    as(null);
    expect((await list()).statusCode).toBe(401);
  });
});

describe('order history after a transfer', () => {
  const history = (user, month = '9') => {
    as(user);
    return call('/orders/:pluginId/:year/:month', 'get', { params: { pluginId: 'acode.test', year: '2026', month } });
  };
  const windows = () => orders.get.mock.calls.map(([, where]) => where.slice(1).map(([, value]) => value));

  beforeEach(() => {
    db.prepare("UPDATE plugin SET user_id = 2 WHERE id = 'acode.test'").run();
    db.prepare(
      "INSERT INTO plugin_transfer (plugin_id, from_user_id, to_user_id, agreement_version, created_at) VALUES ('acode.test', 1, 2, 'v', '2026-10-16 12:00:00')",
    ).run();
  });

  it('shows each owner only their part of the transfer month', async () => {
    expect((await history(OWNER)).statusCode).toBe(200);
    expect((await history(RECIPIENT)).statusCode).toBe(200);
    expect(windows()).toEqual([
      ['2026-10-01', '2026-10-16 12:00:00'],
      ['2026-10-16 12:00:00', '2026-11-01'],
    ]);
  });

  it('keeps months before the transfer with the old owner and later ones with the new owner', async () => {
    expect((await history(RECIPIENT, '8')).statusCode).toBe(403);
    expect((await history(OWNER, '10')).statusCode).toBe(403);
    expect((await history(OWNER, '8')).statusCode).toBe(200);
    expect(windows()).toEqual([['2026-09-01', '2026-10-01']]);
  });

  it('refuses other developers and shows admins the whole month', async () => {
    expect((await history(OTHER)).statusCode).toBe(403);
    expect((await history({ ...OTHER, isAdmin: true })).statusCode).toBe(200);
    expect(windows()).toEqual([['2026-10-01', '2026-11-01']]);
  });
});

describe('hard delete', () => {
  it('cancels a waiting transfer request, so it cannot apply to a plugin published later under the same id', async () => {
    await sendRequest();
    as({ ...OTHER, isAdmin: true });
    const res = await call('/:id', 'delete', { params: { id: 'acode.test' }, query: { mode: 'hard' } });
    expect(res.statusCode).toBe(200);
    expect(requests()[0].status).toBe('cancelled');
  });
});

describe('owner-only writes after a transfer completes mid-request', () => {
  // The transfer lands between the route's owner check and its write.
  const transferMidway = () => {
    afterPluginGet = () => db.prepare("UPDATE plugin SET user_id = 2 WHERE id = 'acode.test'").run();
  };
  afterEach(() => {
    afterPluginGet = null;
  });

  it('does not change the supported editor', async () => {
    transferMidway();
    const res = await call('/:id/supported-editor', 'patch', { params: { id: 'acode.test' }, body: { supported_editor: 'cm' } });
    expect(res.statusCode).toBe(404);
    expect(db.prepare("SELECT supported_editor FROM plugin WHERE id = 'acode.test'").get().supported_editor).toBeNull();
  });

  it('still changes the supported editor for the owner', async () => {
    const res = await call('/:id/supported-editor', 'patch', { params: { id: 'acode.test' }, body: { supported_editor: 'cm' } });
    expect(res.statusCode).toBe(200);
    expect(db.prepare("SELECT supported_editor FROM plugin WHERE id = 'acode.test'").get().supported_editor).toBe('cm');
  });

  it('does not delete the plugin', async () => {
    transferMidway();
    const res = await call('/:id', 'delete', { params: { id: 'acode.test' } });
    expect(res.statusCode).toBe(404);
    expect(db.prepare("SELECT status FROM plugin WHERE id = 'acode.test'").get().status).toBe(1);
  });

  it('still deletes the plugin for the owner', async () => {
    const res = await call('/:id', 'delete', { params: { id: 'acode.test' } });
    expect(res.statusCode).toBe(200);
    expect(db.prepare("SELECT status FROM plugin WHERE id = 'acode.test'").get().status).toBe(3);
  });

  async function pluginZip(version) {
    const zip = new JSZip();
    zip.file('plugin.json', JSON.stringify({ id: 'acode.test', name: 'Test <Plugin>', version, main: 'main.js' }));
    zip.file('icon.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    zip.file('readme.md', '# Test');
    zip.file('main.js', '');
    return { data: await zip.generateAsync({ type: 'nodebuffer' }) };
  }

  it.each([
    ['details', '1.0.0'],
    ['a new version', '1.0.1'],
  ])('does not publish %s from the former owner once it gets the plugin lock', async (_case, version) => {
    const plugin = await pluginZip(version);
    transferMidway();
    const res = await call('/', 'put', { files: { plugin } });
    expect(res.statusCode).toBe(404);
    expect(db.prepare("SELECT user_id, version FROM plugin WHERE id = 'acode.test'").get()).toEqual({ user_id: 2, version: '1.0.0' });
  });
});
