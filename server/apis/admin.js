const path = require('node:path');
const fs = require('node:fs/promises');

const { Router } = require('express');
const moment = require('moment');
const Entity = require('../entities/entity');
const User = require('../entities/user');
const Payment = require('../entities/payment');
const PaymentMethod = require('../entities/paymentMethod');
const AppConfig = require('../entities/appConfig');
const { getWebLoggedInUser } = require('../lib/helpers');
const purchaseOrder = require('../entities/purchaseOrder');
const plugin = require('../entities/plugin');
const RazorpayOrder = require('../entities/razorpayOrder');
const Sponsor = require('../entities/sponsor');
const PluginScan = require('../entities/pluginScan');
const DeveloperStatus = require('../entities/developerStatus');
const ProLinkRequest = require('../entities/proLinkRequest');
const downloadSalesReportCsv = require('../lib/downloadSalesCsv');
const sendEmail = require('../lib/sendEmail');
const notifyByEmail = require('../lib/notifyByEmail');
const { validateModeRegex } = require('../lib/modeRegex');
const { createDashboardAnalytics } = require('../lib/adminDashboardContract');
const { getAdminExchangeRateResponse } = require('../lib/adminExchangeRate');
const { summarizeEvents } = require('../lib/proEvents');
const { notifyRequester, receiptHeaders } = require('../lib/proLink');
const { findProOrder } = require('../lib/proStoreOrder');
const { TOPICS, getDashboardStats } = require('../lib/adminTopics');
const { traffic } = require('../lib/traffic');
const { getLogDb, newestLine, readLines } = require('../lib/logDb');
const { setPluginFeatured } = require('../lib/featuredPlugins');
const { isPluginStatusFilter } = require('../lib/pluginSearch');
const { getSponsorWhereClause } = require('../lib/sponsorScope');
const { getVerificationCandidates } = require('../lib/verificationCandidates');
const earningsReview = require('../lib/earningsReview');
const earningsHoldDetails = require('../lib/earningsHoldDetails');
const recalculateEarnings = require('../lib/recalculateEarnings');
const { createInsights } = require('../lib/adminInsights');
const { createSyncInsights } = require('../lib/adminSync');
const { getTrafficDb } = require('../lib/trafficDb');
const UserSettingsHistory = require('../entities/userSettingsHistory');
const { LIMITS } = require('../lib/settingsDocument');
const db = require('../lib/db');
const createLog = require('../lib/log');
const { approvePlugin, hidePlugin, escapeHtml } = require('./plugin');

const log = createLog('admin');
const DATA_DIR = path.resolve(__dirname, '../../data');

const insights = createInsights(db, { tiers: Sponsor.SPONSOR_TIERS });
const sync = createSyncInsights(db, { getTrafficDb, limits: { copy: LIMITS.storedBytes, versions: UserSettingsHistory.MAX_VERSIONS } });

const router = Router();

router.use('/', async (req, res, next) => {
  const loggedInUser = await getWebLoggedInUser(req);
  if (!loggedInUser?.isAdmin) {
    res.status(401).send({ error: 'Unauthorized' });
    return;
  }

  req.adminUser = loggedInUser;
  next();
});

router.get('/', async (_req, res) => {
  res.send(await getDashboardStats());
});

const INSIGHTS = {
  dashboard: insights.dashboard,
  revenue: insights.overview,
  proUsers: insights.proUsers,
  users: insights.users,
  sponsors: insights.sponsors,
  plugins: insights.plugins,
  payments: insights.payments,
  modes: getModePlugins,
  sync: getSyncInsights,
  settings: getSettingsInsights,
};

/** Statistics of one admin tab, see server/lib/adminInsights.js. */
router.get('/insights/:section', async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { section } = req.params;
    if (!Object.hasOwn(INSIGHTS, section)) return res.status(404).json({ error: 'Unknown section' });
    res.json(await INSIGHTS[section]());
  } catch (error) {
    next(error);
  }
});

const statData = (name) => fs.stat(path.join(DATA_DIR, name)).catch(() => null);

async function getSyncInsights() {
  const [dbFile, disk] = await Promise.all([statData('db.sqlite3'), fs.statfs(DATA_DIR).catch(() => null)]);
  return {
    ...sync.summary(),
    system: {
      database: dbFile?.size ?? null,
      // What is left for this process, without the part that only root may use.
      disk: disk && { free: disk.bavail * disk.bsize, total: disk.blocks * disk.bsize },
    },
  };
}

async function getSettingsInsights() {
  const [threshold, dbFile, trafficFile] = await Promise.all([
    AppConfig.getValue('payment_threshold'),
    ...['db.sqlite3', 'traffic.sqlite3'].map(statData),
  ]);
  const { pro, proOrders } = insights.revenue();
  return {
    pro: { users: insights.users().pro, orders: proOrders, revenue: pro },
    payouts: insights.payouts(threshold),
    system: {
      database: dbFile?.size ?? null,
      traffic: trafficFile?.size ?? null,
      node: process.version,
      uptime: Math.round(process.uptime()),
      environment: process.env.NODE_ENV || 'development',
      migration: db.prepare('SELECT MAX(version) AS version FROM schema_version').get().version,
    },
  };
}

/** Name and status of every plugin that a mode recommends. */
async function getModePlugins() {
  const ids = [...new Set((await readModes()).flatMap(({ pluginIds }) => pluginIds || []))];
  if (!ids.length) return { plugins: [] };
  const rows = await plugin.get([plugin.ID, plugin.NAME, plugin.STATUS], [plugin.ID, ids, 'IN'], { limit: ids.length });
  return { plugins: rows.map(({ id, name, status }) => ({ id, name, status })) };
}

router.get('/exchange-rate/usd', async (_req, res) => {
  const response = await getAdminExchangeRateResponse('USD');
  res.status(response.status).send(response.body);
});

router.get('/analytics', async (_req, res) => {
  try {
    const monthlyRevenue = await Entity.execSql(
      `SELECT month, SUM(total) as total FROM (
        SELECT strftime('%Y-%m', created_at) as month, SUM(amount) as total
        FROM purchase_order
        WHERE CAST(state AS INTEGER) = ? AND created_at >= date('now', '-12 months')
        GROUP BY strftime('%Y-%m', created_at)
        UNION ALL
        SELECT strftime('%Y-%m', created_at) as month, SUM(amount_inr) as total
        FROM razorpay_order
        WHERE product_type = ? AND status = ? AND created_at >= date('now', '-12 months')
        GROUP BY strftime('%Y-%m', created_at)
      ) GROUP BY month ORDER BY month ASC`,
      [purchaseOrder.STATE_PURCHASED, RazorpayOrder.PRODUCT_PRO, RazorpayOrder.STATUS_PAID],
      purchaseOrder,
    );

    const monthlyPayments = await Entity.execSql(
      `SELECT strftime('%Y-%m', created_at) as month, SUM(amount) as total
       FROM payment
       WHERE status = ? AND created_at >= date('now', '-12 months')
       GROUP BY strftime('%Y-%m', created_at)
       ORDER BY month ASC`,
      [Payment.STATUS_PAID],
      Payment,
    );

    const paymentStatus = await Entity.execSql(
      `SELECT
        CASE
          WHEN status = ? THEN 'paid'
          WHEN status = ? THEN 'initiated'
          ELSE 'none'
        END as status,
        COUNT(*) as count
       FROM payment
       GROUP BY status
       ORDER BY count DESC`,
      [Payment.STATUS_PAID, Payment.STATUS_INITIATED],
      Payment,
    );

    const editorDistribution = await Entity.execSql(
      `SELECT supported_editor as editor, COUNT(*) as count
       FROM plugin
       WHERE status = ${plugin.STATUS_APPROVED}
       GROUP BY supported_editor
       ORDER BY count DESC`,
      [],
      plugin,
    );

    const topDevelopers = await Entity.execSql(
      `SELECT u.name, COALESCE(SUM(p.amount), 0) as total
       FROM payment p
       JOIN user u ON u.id = p.user_id
       WHERE p.status = ?
       GROUP BY p.user_id
       ORDER BY total DESC
       LIMIT 10`,
      [Payment.STATUS_PAID],
      Payment,
    );

    const poProviderStatus = await Entity.execSql(
      `SELECT provider,
        CASE
          WHEN CAST(state AS INTEGER) = ? THEN 'Successful'
          WHEN CAST(state AS INTEGER) = ? THEN 'Failed'
          ELSE 'Other'
        END as status,
        COUNT(*) as count
       FROM purchase_order
       -- Those of the website are in razorpay_order, too. Failed ones of both are deleted after 30 days.
       WHERE created_at >= date('now', '-29 days')
         AND NOT EXISTS (SELECT 1 FROM razorpay_order WHERE razorpay_order_id = purchase_order.order_id)
       GROUP BY provider, status`,
      [purchaseOrder.STATE_PURCHASED, purchaseOrder.STATE_CANCELED],
      purchaseOrder,
    );

    const rzpRaw = await Entity.execSql(
      `SELECT status, COUNT(*) as count
       FROM razorpay_order
       -- Another try to pay reuses the order of the first one, with its date.
       WHERE updated_at >= date('now', '-29 days')
       GROUP BY status`,
      [],
      RazorpayOrder,
    );

    const statusLabel = (s) => {
      if (s === RazorpayOrder.STATUS_PAID) return 'Successful';
      if ([RazorpayOrder.STATUS_FAILED, RazorpayOrder.STATUS_CANCELLED, RazorpayOrder.STATUS_REFUNDED].includes(s)) return 'Failed';
      return 'Other';
    };

    const statusMap = {};
    for (const row of poProviderStatus) {
      const key = `${row.provider}|${row.status}`;
      statusMap[key] = (statusMap[key] || 0) + Number(row.count);
    }
    for (const row of rzpRaw) {
      const key = `razorpay|${statusLabel(row.status)}`;
      statusMap[key] = (statusMap[key] || 0) + Number(row.count);
    }
    const providerStatus = Object.entries(statusMap).map(([key, count]) => {
      const [provider, status] = key.split('|');
      return { provider, status, count };
    });

    res.send(createDashboardAnalytics({ monthlyRevenue, monthlyPayments, paymentStatus, editorDistribution, topDevelopers, providerStatus }));
  } catch (err) {
    res.status(500).send({ error: err.message });
  }
});

router.get('/reports/:year/:month', async (req, res) => {
  const year = Number(req.params.year);
  const month = Number(req.params.month);
  const { type = 'sales' } = req.query;
  if (!Number.isInteger(year) || year < 1970 || year > 9999 || !Number.isInteger(month) || month < 1 || month > 12) {
    res.status(400).send({ error: 'Invalid month' });
    return;
  }
  if (!['sales', 'earnings'].includes(type)) {
    res.status(400).send({ error: 'Invalid report type. Must be "sales" or "earnings".' });
    return;
  }
  try {
    res.download(await downloadSalesReportCsv(year, month, type));
  } catch (error) {
    if (error.code !== 'REPORT_MISSING') throw error;
    res.status(404).send({ error: error.message });
  }
});

router.get('/users', async (req, res) => {
  const { page = 1, limit = 10, name, email, filter } = req.query;
  const pageNum = Math.max(parseInt(page, 10) || 1, 1);
  const limitNum = Math.max(Math.min(parseInt(limit, 10) || 10, 100), 1);
  const where = [];

  if (name) {
    where.push([User.NAME, name, 'LIKE']);
  }
  if (email) {
    where.push([User.EMAIL, email, 'LIKE']);
  }
  if (filter === 'pro') where.push([User.ACODE_PRO, 1]);
  if (filter === 'verified') where.push([User.VERIFIED, 1]);
  if (filter === 'developers') {
    // An empty list would not be valid SQL.
    const developers = db.prepare('SELECT DISTINCT user_id FROM plugin WHERE status <> 3 AND user_id IS NOT NULL').pluck().all();
    where.push([User.ID, developers.length ? developers : [0], 'IN']);
  }
  if (filter === 'restricted') {
    const restricted = DeveloperStatus.restrictedIds();
    where.push([User.ID, restricted.length ? restricted : [0], 'IN']);
  }

  const count = await User.count(where);
  const users = await User.get(User.safeColumns, where, {
    page: pageNum,
    limit: limitNum,
  });
  const changes = DeveloperStatus.latestOf(users.map((user) => user.id));
  res.send({
    pages: Math.ceil(count / limitNum),
    users: users.map((user) => ({ ...user, developer_status: presentDeveloperStatus(changes.get(user.id)) })),
    total: count,
  });
});

function presentDeveloperStatus(change) {
  if (!change) return { status: DeveloperStatus.NORMAL };
  return { status: change.status, reason: change.reason, changedAt: change.created_at, changedBy: change.changed_by_name };
}

const DEVELOPER_STATUS_EMAILS = {
  [DeveloperStatus.NORMAL]: ['You can publish plugins normally again', 'The limits on publishing plugins with your Acode account were removed.'],
  [DeveloperStatus.LIMITED]: [
    'Your plugin publishing is limited',
    `Every update of your plugins now waits for a review before it goes live, and you can have one new plugin waiting for approval at a time.
You can't transfer plugins to another account. Your published plugins stay available.`,
  ],
  [DeveloperStatus.SUSPENDED]: [
    'Your plugin publishing is suspended',
    "You can't submit new plugins or updates with your Acode account, or transfer plugins to another one. Your published plugins and your earnings are not affected.",
  ],
};

router.put('/user/:id/developer-status', async (req, res) => {
  try {
    const { status } = req.body || {};
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (!DeveloperStatus.STATUSES.includes(status)) {
      res.status(400).send({ error: `Status must be one of: ${DeveloperStatus.STATUSES.join(', ')}` });
      return;
    }
    if (!reason) {
      res.status(400).send({ error: 'A reason is required' });
      return;
    }
    if (reason.length > DeveloperStatus.REASON_MAX_LENGTH) {
      res.status(400).send({ error: `The reason can have up to ${DeveloperStatus.REASON_MAX_LENGTH} characters` });
      return;
    }

    const [user] = await User.get([User.ID, User.NAME, User.EMAIL, User.ROLE], [User.ID, Number(req.params.id)]);
    if (!user || user.role === User.ROLE_DELETED) {
      res.status(404).send({ error: 'User not found' });
      return;
    }
    if (user.role === 'admin') {
      res.status(400).send({ error: 'Admins cannot be limited or suspended' });
      return;
    }

    DeveloperStatus.change({ userId: user.id, status, reason, changedBy: req.adminUser.id });
    res.send(presentDeveloperStatus(DeveloperStatus.latestOf([user.id]).get(user.id)));

    const [subject, text] = DEVELOPER_STATUS_EMAILS[status];
    Promise.resolve()
      .then(() => sendEmail(user.email, user.name, subject, `<p>${text}</p><p><strong>Reason:</strong> ${escapeHtml(reason)}</p>`))
      .catch((error) => log.error('Developer status email not sent', { error, user: user.id }));
  } catch (error) {
    log.error('Developer status not changed', { error, user: req.params.id });
    if (!res.headersSent) res.status(500).send({ error: 'Unable to change the status, please try again.' });
  }
});

router.get('/verification-candidates', (req, res) => {
  try {
    res.send(getVerificationCandidates({ includeVerified: req.query.includeVerified === 'true' }));
  } catch (error) {
    log.error('Verification candidates not loaded', { error });
    res.status(500).send({ error: 'Failed to load verification candidates' });
  }
});

router.get('/payments', async (req, res) => {
  const { status, page = 1, limit = 10 } = req.query;
  const textParam = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
  // `search` matches name or email; `name` and `email` filter their own column.
  const search = textParam(req.query.search);
  const name = textParam(req.query.name);
  const email = textParam(req.query.email);
  const pageNum = parseInt(page, 10) || 1;
  const limitNum = Math.min(parseInt(limit, 10) || 10, 100);

  const where = [];

  if (status && status !== 'all') {
    where.push([Payment.STATUS, Payment.statusInt(status)]);
  }

  let payments;
  let total;

  if (search || name || email) {
    payments = await Payment.for('internal').get(where);

    const has = (value, text) => !text || Boolean(value?.toLowerCase().includes(text));
    payments = payments.filter(
      (p) => (!search || has(p.user_name, search) || has(p.user_email, search)) && has(p.user_name, name) && has(p.user_email, email),
    );

    // Their ids are random.
    payments.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || b.id - a.id);
    total = payments.length;
    const offset = (pageNum - 1) * limitNum;
    payments = payments.slice(offset, offset + limitNum);
  } else {
    total = await Payment.count(where);
    payments = await Payment.get(where, { page: pageNum, limit: limitNum });
  }

  const pages = Math.ceil(total / limitNum);

  res.send({ payments, pages, total });
});

router.get('/payment-method/:id', async (req, res) => {
  const { id } = req.params;
  const [row] = await PaymentMethod.get([PaymentMethod.ID, id]);
  if (!row) {
    res.status(404).send({ error: 'Payment method not found' });
    return;
  }
  res.send(row);
});

router.patch('/payment', async (req, res) => {
  const { id, status } = req.body;
  const statusInt = Payment.statusInt(status);
  // One statement, so that of two requests at the same time only the one that changed the status sends the email.
  const [changed] = await Entity.execSql(
    'UPDATE payment SET status = ? WHERE id = ? AND status <> ? RETURNING id',
    [statusInt, id, statusInt],
    Payment,
  );
  const [row] = await Payment.get([Payment.ID, id]);
  if (!row) {
    res.status(404).send({ error: 'Payout not found' });
    return;
  }
  res.send(row);

  if (statusInt !== Payment.STATUS_PAID || !changed) return;
  const [user] = await User.get([User.ID, row.user_id]);
  // A payout can cover several months.
  const [from, to] = [row.date_from, row.date_to].map((date) => moment(date).format('MM-YYYY'));
  const message = `Your payment for ${from === to ? from : `${from} to ${to}`} has been sent.`;

  notifyByEmail(user.email, user.name, 'Payment Sent', message);
});

router.delete('/user/:id', async (req, res) => {
  const { id } = req.params;
  const [user] = await User.get([User.ID, id]);
  if (!user) {
    res.status(404).send({ error: 'User not found' });
    return;
  }
  if (['admin', 'deleted'].includes(user.role)) {
    res.status(400).send({ error: user.role === 'admin' ? 'Admin accounts cannot be deleted' : 'This account is already deleted' });
    return;
  }
  await User.delete([User.ID, id]);
  res.send(user);
});

const HTML_TAG = /<\/?(a|p|br|div|span|ul|ol|li|strong|b|em|i|u|h[1-6]|img|table|hr)\b[^>]*>/i;
/** Others only count as a pair, because a text can mention one of them. */
const HTML_PAIR = /<(code|pre|blockquote|small|center|font|s|sub|sup)\b[^>]*>[\s\S]*<\/\1>/i;
/** This many refused in a row end a mailing. */
const MAX_FAILED_EMAILS = 10;
const ALLOWED_FILTERS = ['all', 'with_plugins', 'with_paid_plugins', 'with_payment'];

router.get('/email-recipients-count', async (req, res) => {
  const { filter = 'all' } = req.query;
  if (!ALLOWED_FILTERS.includes(filter)) {
    res.status(400).send({ error: 'Invalid filter' });
    return;
  }
  const count = await User.countUsersByFilter(filter);
  res.send({ count });
});

router.post('/send-email', async (req, res) => {
  const { filter = 'all', subject, message } = req.body;
  if (!ALLOWED_FILTERS.includes(filter)) {
    res.status(400).send({ error: 'Invalid filter' });
    return;
  }
  if (!subject?.trim() || !message?.trim()) {
    res.status(400).send({ error: 'Subject and message are required' });
    return;
  }
  const users = await User.getUsersByFilter(filter);
  const text = message.trim();
  // Only a message with tags is HTML. Any other one keeps its lines, and what looks like a tag.
  const html = HTML_TAG.test(text) || HTML_PAIR.test(text) ? text : escapeHtml(text).replace(/\r?\n/g, '<br>');
  let sent = 0;
  let failedInRow = 0;
  let lastError;
  for (const user of users) {
    try {
      await sendEmail(user.email, user.name, subject.trim(), html);
      sent += 1;
      failedInRow = 0;
    } catch (error) {
      lastError = error;
      failedInRow += 1;
      // The server for emails doesn't work, and every try would wait for it.
      if (failedInRow === MAX_FAILED_EMAILS) break;
    }
  }
  const failed = users.length - sent;
  if (failed) log.error('Mailing not sent to everyone', { error: lastError, sent, failed });
  if (failed && !sent) {
    res.status(502).send({ error: 'No email could be sent' });
    return;
  }
  res.send({ sent, failed });
});

const ALLOWED_CONFIG_KEYS = ['acode_pro_price', 'payment_threshold', 'paypal_payouts_enabled'];

router.get('/config', async (_req, res) => {
  try {
    const config = {};
    for (const key of ALLOWED_CONFIG_KEYS) {
      config[key] = await AppConfig.getValue(key);
    }
    res.send(config);
  } catch {
    res.status(500).send({ error: 'Failed to fetch config' });
  }
});

router.put('/config', async (req, res) => {
  try {
    const { key, value } = req.body;

    if (!key || value === undefined || value === null) {
      res.status(400).send({ error: 'Key and value are required' });
      return;
    }

    if (!ALLOWED_CONFIG_KEYS.includes(key)) {
      res.status(400).send({ error: `Invalid config key: ${key}` });
      return;
    }

    if (key === 'acode_pro_price') {
      const price = Number(value);
      if (Number.isNaN(price) || price <= 0) {
        res.status(400).send({ error: 'Price must be a positive number' });
        return;
      }
    }

    if (key === 'payment_threshold') {
      const threshold = Number(value);
      if (Number.isNaN(threshold) || threshold <= 0 || !Number.isInteger(threshold)) {
        res.status(400).send({ error: 'Threshold must be a positive integer' });
        return;
      }
    }

    if (key === 'paypal_payouts_enabled') {
      if (typeof value !== 'boolean') {
        res.status(400).send({ error: 'PayPal payouts must be turned on or off' });
        return;
      }

      await AppConfig.setValue(key, value ? '1' : '0');
      res.send({ success: true, key, value });
      return;
    }

    await AppConfig.setValue(key, value);
    res.send({ success: true, key, value });
  } catch {
    res.status(500).send({ error: 'Failed to update config' });
  }
});

router.get('/earnings-holds', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { holds, invalidMarkers } = await earningsReview.listAll();
    res.send({ holds: await earningsHoldDetails(holds), invalidMarkers });
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

/** Months are zero-based. Sends the error itself and returns null when the period is invalid. */
function getHeldPeriod(req, res) {
  const userId = Number(req.params.userId);
  const year = Number(req.params.year);
  const month = Number(req.params.month);
  if (
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    !Number.isSafeInteger(year) ||
    year < 1970 ||
    !Number.isInteger(month) ||
    month < 0 ||
    month > 11
  ) {
    res.status(400).send({ error: 'Invalid user, year or month (0-11)' });
    return null;
  }
  return { userId, year, month };
}

// Months are zero-based, matching GET /earnings-holds and the earnings APIs.
// Clear only after manual reconciliation; recalculating a paid month is not a refund.
router.delete('/earnings-holds/:userId/:year/:month', async (req, res) => {
  const period = getHeldPeriod(req, res);
  if (!period) return;
  const { userId, year, month } = period;
  const held = req.body?.snapshot;
  if (held === undefined) {
    res.status(428).send({ error: 'Supply the snapshot from the reviewed earnings-holds listing.' });
    return;
  }
  if (!Array.isArray(held) || !held.length || held.some((row) => !row || typeof row.key !== 'string' || typeof row.value !== 'string')) {
    res.status(400).send({ error: 'Invalid earnings review snapshot.' });
    return;
  }
  try {
    const removed = await earningsReview.clear(userId, year, month, held);
    log.info('Earnings holds cleared', {
      admin: req.adminUser.id,
      user: userId,
      month: `${year}-${month + 1}`,
      codes: [...new Set(removed.map((hold) => hold.code))].join(', '),
    });
    res.send({ success: true, clearedCodes: [...new Set(removed.map((hold) => hold.code))] });
  } catch (error) {
    if ([400, 409].includes(error.statusCode)) {
      res.status(error.statusCode).send({ error: error.message });
      return;
    }
    log.error('Earnings holds not cleared', { error, user: userId, month: `${year}-${month + 1}` });
    res.status(500).send({ error: 'Failed to clear earnings hold' });
  }
});

// Saves the month again without starting a payout.
router.post('/earnings-holds/:userId/:year/:month/recalculate', async (req, res) => {
  const period = getHeldPeriod(req, res);
  if (!period) return;
  const { userId, year, month } = period;
  try {
    const result = await recalculateEarnings(userId, year, month);
    log.info('Earnings recalculated', { admin: req.adminUser.id, user: userId, month: `${year}-${month + 1}`, earnings: result.earnings });
    res.send({ success: true, ...result });
  } catch (error) {
    if ([400, 404, 409].includes(error.statusCode)) {
      res.status(error.statusCode).send({ error: error.message });
      return;
    }
    log.error('Earnings not recalculated', { error, user: userId, month: `${year}-${month + 1}` });
    res.status(500).send({ error: 'Failed to recalculate earnings' });
  }
});

/** One update of what the admin WebSocket sends (see server/lib/adminLive.js). */
router.get('/live', async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { topic, param } = req.query;
    const data = typeof topic === 'string' && Object.hasOwn(TOPICS, topic) ? await TOPICS[topic].read(param) : null;
    if (!data) return res.status(400).json({ error: 'Invalid topic' });
    res.json(data);
  } catch (error) {
    next(error);
  }
});

/** Which requests failed and why, for the Traffic tab. */
router.get('/failed-requests', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { range, kind } = req.query;
  const data = traffic.failed(range, kind);
  if (!data) return res.status(400).json({ error: 'Invalid range or kind' });
  res.json(data);
});

const LOG_LINES = 100;

/** Lines of the server log, the latest first, for the Logs tab. `from` and `to` are in ms, `before` and `after` are ids. */
router.get('/logs', async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { level = '', area = '', text = '', ...rest } = req.query;
    const numbers = ['from', 'to', 'before', 'after'].filter((name) => rest[name] !== undefined).map((name) => [name, Number(rest[name])]);
    const valid =
      (level === '' || createLog.LEVELS.includes(level)) &&
      [area, text].every((value) => typeof value === 'string' && value.length <= 100) &&
      numbers.every(([, value]) => Number.isSafeInteger(value) && value >= 0);
    if (!valid) return res.status(400).json({ error: 'Invalid filter' });
    const logDb = getLogDb();
    // Before reading, so that a line that is saved meanwhile is not taken for a known one.
    const newest = newestLine(logDb);
    const found = await readLines(logDb, { level, area, text, ...Object.fromEntries(numbers) }, LOG_LINES);
    res.json({ ...found, newest, areas: createLog.areas() });
  } catch (error) {
    next(error);
  }
});

/** Work waiting for an admin, shown as badges in the admin menu. */
router.get('/attention', async (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    const [updates, { holds, invalidMarkers }] = await Promise.all([
      PluginScan.count([PluginScan.STATUS, PluginScan.STATUS_PENDING]),
      earningsReview.listAll(),
    ]);
    res.json({ updates, holds: holds.length + invalidMarkers.length, proLinks: ProLinkRequest.countPending() });
  } catch (error) {
    next(error);
  }
});

// Requests to add Pro from a store to an account, see server/apis/proLink.js.
router.get('/pro-links', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { status = ProLinkRequest.STATUS_PENDING } = req.query;
  if (!ProLinkRequest.STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status' });
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = 20;
  res.json({
    requests: ProLinkRequest.list(status, { search, page, limit }),
    pages: Math.ceil(ProLinkRequest.count(status, search) / limit),
    pending: ProLinkRequest.countPending(),
  });
});

router.get('/pro-links/:id/receipt', (req, res) => {
  const receipt = ProLinkRequest.receiptOf(Number(req.params.id));
  if (!receipt) return res.status(404).json({ error: 'This receipt was deleted.' });
  res.set(receiptHeaders(Number(req.params.id), receipt.type)).send(receipt.content);
});

router.put('/pro-links/:id', async (req, res, next) => {
  const id = Number(req.params.id);
  const { status } = req.body || {};
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  try {
    if (status === ProLinkRequest.STATUS_APPROVED) {
      // It may have been refunded since the request was sent.
      const { store, order_id: orderId } = ProLinkRequest.waiting(id);
      await findProOrder(store, orderId);
      notifyRequester(ProLinkRequest.approve(id, req.adminUser.id), 'approved');
    } else if ([ProLinkRequest.STATUS_REJECTED, ProLinkRequest.STATUS_REMOVED].includes(status)) {
      if (!reason) return res.status(400).json({ error: 'A reason is required' });
      if (reason.length > ProLinkRequest.REASON_MAX_LENGTH) {
        return res.status(400).json({ error: `The reason can have up to ${ProLinkRequest.REASON_MAX_LENGTH} characters` });
      }
      const decide = status === ProLinkRequest.STATUS_REMOVED ? 'remove' : 'reject';
      const request = ProLinkRequest[decide](id, reason, req.adminUser.id);
      // The email says that Pro is gone, but the account can have another purchase.
      if (request.lostPro !== false) notifyRequester(request, status, reason);
    } else {
      return res.status(400).json({ error: 'Unknown status' });
    }
    res.json({ status });
  } catch (error) {
    if (error instanceof ProLinkRequest.ProLinkError) return res.status(error.status).json({ error: error.message });
    next(error);
  }
});

router.get('/pro-events', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    res.json(summarizeEvents());
  } catch (error) {
    next(error);
  }
});

const promotionStore = require('../lib/promotions');
router.get('/promotions', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    res.json(promotionStore.listPromotions(req.query.status === 'archived').map((row) => ({ ...row, analytics: promotionStore.analytics(row.id) })));
  } catch (error) {
    next(error);
  }
});
router.get('/promotions/requests', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    res.json(promotionStore.requestAnalytics());
  } catch (error) {
    next(error);
  }
});
router.put('/promotions', (req, res, next) => {
  try {
    if (req.body?.promotion) {
      const promotion = promotionStore.savePromotion(req.body.promotion);
      return res.json({ message: 'success', promotion: { ...promotion, analytics: promotionStore.analytics(promotion.id) } });
    }
    const promotions = promotionStore.savePromotions(req.body?.promotions);
    res.json({ message: 'success', promotions: promotions.map((row) => ({ ...row, analytics: promotionStore.analytics(row.id) })) });
  } catch (error) {
    if (error instanceof promotionStore.PromotionValidationError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

const modePluginsFile = path.resolve(__dirname, '../../data/mode-plugins.json');

router.get('/modes', async (_req, res) => {
  try {
    res.json(await readModes());
  } catch {
    res.status(500).json({ error: 'Failed to read mode plugins' });
  }
});

async function readModes() {
  try {
    return JSON.parse(await fs.readFile(modePluginsFile, 'utf8')).modes || [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

router.put('/modes', async (req, res) => {
  try {
    const { modes } = req.body;
    if (!Array.isArray(modes)) {
      res.status(400).json({ error: 'modes must be an array' });
      return;
    }
    const normalizedModes = [];
    for (const m of modes) {
      const regex = String(m.regex || m.mode || '').trim();
      if (!regex || !Array.isArray(m.pluginIds)) {
        res.status(400).json({ error: 'Each mode must have regex (string) and pluginIds (array)' });
        return;
      }
      const regexValidation = validateModeRegex(regex);
      if (!regexValidation.valid) {
        res.status(400).json({ error: `Invalid regex "${regex}": ${regexValidation.error}` });
        return;
      }
      normalizedModes.push({
        regex,
        pluginIds: [...new Set(m.pluginIds.map((id) => String(id).trim()).filter(Boolean))],
      });
    }
    const regexes = normalizedModes.map((m) => m.regex);
    if (new Set(regexes).size !== regexes.length) {
      res.status(400).json({ error: 'Duplicate mode regexes are not allowed' });
      return;
    }
    const allIds = [...new Set(normalizedModes.flatMap((m) => m.pluginIds))];
    if (allIds.length) {
      const existing = await plugin.get([plugin.ID], [plugin.ID, allIds, 'IN'], { limit: allIds.length });
      const existingIds = new Set(existing.map((r) => String(r.id)));
      const invalid = allIds.filter((id) => !existingIds.has(String(id)));
      if (invalid.length) {
        res.status(400).json({ error: `Plugin(s) not found: ${invalid.join(', ')}` });
        return;
      }
    }
    const tmpFile = `${modePluginsFile}.tmp`;
    await fs.writeFile(tmpFile, JSON.stringify({ modes: normalizedModes }, null, 2));
    await fs.rename(tmpFile, modePluginsFile);
    res.json({ message: 'success', modes: normalizedModes });
  } catch {
    res.status(500).json({ error: 'Failed to save mode plugins' });
  }
});

router.get('/sponsors', async (req, res) => {
  const page = parseInt(req.query.page, 10) || 1;
  const limit = parseInt(req.query.limit, 10) || 10;
  const where = [];
  if (['active', 'expired'].includes(req.query.status)) {
    const [status, , expiry] = getSponsorWhereClause(Sponsor, req.query.status);
    where.push(status, expiry);
  } else if (req.query.status === 'paid') {
    where.push([Sponsor.STATUS, Sponsor.STATE_PURCHASED]);
  } else if (req.query.status === 'canceled') {
    where.push([Sponsor.STATUS, Sponsor.STATE_CANCELED]);
  } else if (req.query.status === 'pending') {
    where.push([Sponsor.STATUS, Sponsor.STATE_PENDING]);
  }
  const total = await Sponsor.count(where);
  const SPONSOR_ADMIN_COLUMNS = [
    Sponsor.ID,
    Sponsor.NAME,
    Sponsor.TIER,
    Sponsor.EMAIL,
    Sponsor.STATUS,
    Sponsor.REASON,
    Sponsor.AMOUNT,
    Sponsor.CREATED_AT,
    Sponsor.EXPIRES_AT,
    Sponsor.ORDER_ID,
  ];

  const sponsors = await Sponsor.get(SPONSOR_ADMIN_COLUMNS, where, {
    page,
    limit,
    orderBy: 'created_at DESC',
  });
  res.send({
    pages: Math.ceil(total / limit),
    // Testers pay nothing in the sandbox of the App Store, so these are in no statistics.
    sponsors: sponsors.map(({ order_id: orderId, ...sponsor }) => ({
      ...sponsor,
      ...insights.sponsorAmount(sponsor),
      test: String(orderId).startsWith('appstore:Sandbox:'),
    })),
    total,
  });
});

router.get('/plugins/search', async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || q.length < 2) {
      res.json([]);
      return;
    }
    const where = [[plugin.STATUS, plugin.STATUS_DELETED, '<>'], [plugin.ID, q, 'LIKE'], 'OR', [plugin.NAME, q, 'LIKE']];
    const rows = await plugin.get([plugin.ID, plugin.NAME], where, { limit: 10, page: 1 });
    res.json(rows.map((r) => ({ id: r.id, name: r.name })));
  } catch {
    res.status(500).json({ error: 'Failed to search plugins' });
  }
});

// The unique id keeps ties in the same order on every page.
const PLUGIN_SORTS = {
  downloads: 'CAST(downloads AS INTEGER) DESC, id',
  updated: 'COALESCE(package_updated_at, created_at) DESC, id',
  name: 'name COLLATE NOCASE, id',
};

router.get('/plugins', async (req, res) => {
  const { page = 1, limit = 10, search, status, sort } = req.query;
  const pageNum = parseInt(page, 10) || 1;
  const limitNum = Math.min(parseInt(limit, 10) || 10, 100);

  const where = [];

  if (search) {
    where.push([plugin.NAME, search, 'LIKE']);
  }
  if (isPluginStatusFilter(status)) {
    where.push([plugin.STATUS, status]);
  } else {
    where.push([plugin.STATUS, plugin.STATUS_DELETED, '<>']);
  }

  const total = await plugin.count(where);
  const plugins = await plugin.get(['*'], where, {
    page: pageNum,
    limit: limitNum,
    ...(Object.hasOwn(PLUGIN_SORTS, sort || '') && { orderBy: PLUGIN_SORTS[sort] }),
  });

  res.send({
    pages: Math.ceil(total / limitNum),
    plugins: plugins.map((p) => ({ ...p, featured: p.status === plugin.STATUS_APPROVED && Boolean(p.featured) })),
    total,
  });
});

router.patch('/plugin', async (req, res) => {
  try {
    const { id, status, shown, supported_editor, featured } = req.body;

    if (!id) {
      res.status(400).send({ error: 'Plugin ID is required' });
      return;
    }

    if (featured !== undefined) {
      const result = setPluginFeatured(id, featured);
      res.status(result.status || 200).send(result);
      return;
    }

    const where = [[plugin.ID, id]];
    if (status !== undefined && status !== null && status !== '') {
      const statusInt = parseInt(status, 10);
      if (![plugin.STATUS_PENDING, plugin.STATUS_APPROVED, plugin.STATUS_REJECTED, plugin.STATUS_DELETED].includes(statusInt)) {
        res.status(400).send({ error: 'Invalid status' });
        return;
      }
      const refusal = statusInt === plugin.STATUS_APPROVED ? await approvePlugin(id, shown) : hidePlugin(id, statusInt, shown);
      if (refusal) {
        res.status(refusal.status).send({ error: refusal.error });
        return;
      }
    }

    if (supported_editor) {
      if (!['cm', 'ace', 'all'].includes(supported_editor)) {
        res.status(400).send({ error: 'Invalid editor type. Must be cm, ace, or all' });
        return;
      }
      await plugin.update([plugin.SUPPORTED_EDITOR, supported_editor], where);
    }

    const [updated] = await plugin.get(['*'], where);
    res.send(updated);
  } catch (err) {
    res.status(500).send({ error: err.message });
  }
});

module.exports = router;
