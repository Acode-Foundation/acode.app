const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');
const moment = require('moment');
const { Router } = require('express');
const { google } = require('googleapis');
const Plugin = require('../entities/plugin');
const User = require('../entities/user');
const Order = require('../entities/purchaseOrder');
const Download = require('../entities/download');
const PluginScan = require('../entities/pluginScan');
const PluginTransfer = require('../entities/pluginTransfer');
const PluginTransferRequest = require('../entities/pluginTransferRequest');
const PluginTransferRefusal = require('../entities/pluginTransferRefusal');
const ApiKey = require('../entities/apiKey');
const DeveloperStatus = require('../entities/developerStatus');
const badWords = require('../badWords.json');
const { getLoggedInUser, getWebLoggedInUser, getPluginSKU, detectUserCurrency, formatAmount } = require('../lib/helpers');
const { getApiKeyAuth } = require('../lib/apiKeyAuth');
const { SCOPE_PLUGIN_CREATE, SCOPE_PLUGIN_PUBLISH, MAX_PLUGINS_PER_KEY, hasScope } = require('../lib/apiKey');
const getRazorpay = require('../lib/razorpay');
const sendEmail = require('../lib/sendEmail');
const { convertPrice } = require('../lib/exchangeRates');
const { googlePurchaseAmount, googlePurchaseCompletion, purchaseErrorReason } = require('../lib/googlePurchase');
const checkGooglePurchaseAccounting = require('../lib/checkGooglePurchaseAccounting');
const { isModeKeywordSafe, validateModeRegex } = require('../lib/modeRegex');
const { pluginUploadLimiter, pluginAdminLimiter, pluginScanReadLimiter, pluginTransferLimiter } = require('../lib/rateLimits');
const { LICENSES, normalizeLicense } = require('../lib/pluginLicense');
const { pluginSearchWhere, pluginSearchRank, isPluginStatusFilter } = require('../lib/pluginSearch');
const db = require('../lib/db');
const earningsReview = require('../lib/earningsReview');
const updateEarnings = require('../lib/updateEarnings');
const pluginOwnership = require('../lib/pluginOwnership');
const { safeRepositoryUrl } = require('../../shared/repositoryUrl');
const {
  scanUpload,
  decideUpdate,
  scanRowFields,
  serializeChanges,
  parseChanges,
  presentScan,
  sha256,
  fileInDir,
  replaceWithRollback,
  planLiveZipRepair,
  pickOrphanedStagedFiles,
  stagedFilePattern,
  backupFilePattern,
  transitionScan,
  supersedePendingScans,
} = require('../lib/pluginScanner');
const { createProcessLock } = require('../lib/processLock');

const androidpublisher = google.androidpublisher('v3');

const router = Router();
const MIN_PRICE = 10;
const MAX_PRICE = 10000;

async function saveGooglePurchase(columns, purchase, pluginId, existing) {
  const amountColumn = columns.find(([column]) => column === Order.AMOUNT);
  const orderId = typeof purchase.orderId === 'string' ? purchase.orderId.trim() : '';
  if (orderId) columns.push([Order.ORDER_ID, orderId]);

  // Token rotation must not depend on the plugin's current sale price.
  if (!existing && orderId) [existing] = await Order.for('internal').get([Order.ORDER_ID, orderId]);
  if (!existing) {
    // Use the database registration timestamp. Backdating a late restore would
    // put it in a closed month that the monthly earnings job never revisits.
    const amount = googlePurchaseAmount(amountColumn?.[1]);
    amountColumn[1] = amount;
    try {
      await Order.insert(...columns);
      return;
    } catch (error) {
      if (error.code !== 'SQLITE_CONSTRAINT_UNIQUE') throw error;
      if (!orderId) throw new Error('Purchase is already registered. Please try again or contact Acode support.');
    }
    // A validated token may be registered twice or rotate for the same Google order.
    // Keep the existing accounting record; never let a shared SKU unlock another plugin.
    [existing] = await Order.for('internal').get([Order.ORDER_ID, orderId]);
  }
  if (
    !existing ||
    (existing.provider ?? Order.PROVIDER_GOOGLE_PLAY) !== Order.PROVIDER_GOOGLE_PLAY ||
    String(existing.plugin_id) !== String(pluginId) ||
    Number(existing.state) === Order.STATE_CANCELED
  ) {
    throw new Error('Purchase not active for this plugin.');
  }

  const token = columns.find(([column]) => column === Order.TOKEN)?.[1];
  const userId = columns.find(([column]) => column === Order.USER_ID)?.[1];
  const updates = [];
  const completing = Number(existing.state) === Order.STATE_PENDING && Number(purchase.purchaseState) === Order.STATE_PURCHASED;
  if (completing) {
    // Resolve the amount first so a hold is only placed for an order that can complete.
    const completion = googlePurchaseCompletion(existing, amountColumn?.[1]);
    // An ambiguous legacy month holds the developer's earnings, not the buyer's purchase.
    // Google's order ID is saved below; give the hold the ID the completed purchase will have.
    await checkGooglePurchaseAccounting({ ...existing, order_id: existing.order_id || orderId || null });
    updates.push([Order.STATE, Order.STATE_PURCHASED], ...Object.entries(completion));
    if (orderId && !existing.order_id) updates.push([Order.ORDER_ID, orderId]);
  }
  // A replacement token must not transfer an existing entitlement to another account.
  if (existing.user_id == null || String(existing.user_id) === String(userId)) {
    if (token && token !== existing.token) updates.push([Order.TOKEN, token]);
    if (existing.user_id == null && userId != null) updates.push([Order.USER_ID, userId]);
  }
  if (updates.length) {
    try {
      await Order.update(updates, [
        [Order.ID, existing.id],
        [Order.USER_ID, existing.user_id ?? null],
        [Order.TOKEN, existing.token],
        [Order.STATE, existing.state],
      ]);
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new Error('Purchase is already registered. Please try again or contact Acode support.');
      }
      throw error;
    }
    if (completing) {
      const [saved] = await Order.for('internal').get([Order.STATE], [Order.ID, existing.id]);
      if (Number(saved?.state) !== Order.STATE_PURCHASED) throw new Error('Purchase not active.');
    }
  }
}
const VERSION_REGEX = /^\d+\.\d+\.\d+$/;
const PRICE_NEEDS_WEBSITE = 'Price changes cannot be published with an API key. Update the price from the website.';
const ID_REGEX = /^[a-z][a-z0-9._]{3,49}$/i;
// `downloads` is stored as TEXT, so it must be cast or "900" sorts above "21004".
const DOWNLOADS_DESC = 'CAST(downloads AS INTEGER) DESC';
const FEATURED_DESC = 'CASE WHEN status = 1 THEN featured ELSE 0 END DESC';
// Verified authors get a 25% boost in popularity-based rankings.
const RANK_WEIGHT = '(CASE WHEN author_verified = 1 THEN 1.25 ELSE 1 END)';
const RELEASE_DATE = 'COALESCE(package_updated_at, created_at)';
// A missing package timestamp gets the lowest weight, even for a newly created listing.
const POPULAR_WEIGHT = `${RANK_WEIGHT} * (CASE
  WHEN package_updated_at >= datetime('now', '-30 days') THEN 1.25
  WHEN package_updated_at >= datetime('now', '-180 days') THEN 0.75
  ELSE 0.25 END)`;
const WEIGHTED_DOWNLOADS_DESC = `CAST(downloads AS INTEGER) * ${RANK_WEIGHT} DESC`;
const LIST_ORDER = Object.fromEntries(
  Object.entries({
    popular: [
      FEATURED_DESC,
      `votes_up * ${POPULAR_WEIGHT} DESC`,
      `CAST(downloads AS INTEGER) * ${POPULAR_WEIGHT} DESC`,
      'comment_count DESC',
      `${RELEASE_DATE} DESC`,
      'votes_down ASC',
    ],
    // Unique installs over the last week, read through the (plugin_id, created_at) index.
    trending: [
      `(SELECT COUNT(*) FROM download d WHERE d.plugin_id = listing.id AND d.created_at >= datetime('now', '-7 days')) * ${RANK_WEIGHT} DESC`,
      WEIGHTED_DOWNLOADS_DESC,
    ],
    downloads: [WEIGHTED_DOWNLOADS_DESC, DOWNLOADS_DESC],
    // Smoothed approval ratio, so one upvote doesn't outrank hundreds of mostly positive reviews.
    rating: [`(votes_up + 1.0) / (votes_up + votes_down + 2) * ${RANK_WEIGHT} DESC`, 'votes_up DESC', DOWNLOADS_DESC],
    updated: [`${RELEASE_DATE} DESC`],
    newest: ['created_at DESC'],
    name: ['name COLLATE NOCASE ASC'],
    // The unique id last keeps ties in the same order on every request, so pages don't repeat or skip plugins.
  }).map(([key, order]) => [key, [...order, 'id ASC']]),
);

function legacyModeScore(mode, keyword) {
  if (mode === keyword) return 100;
  if (mode.startsWith(keyword)) return 80 - keyword.length;
  if (mode.includes(keyword)) return 50 + keyword.length;
  return 0;
}

/**
 * Score a mode entry against a search keyword.
 * Returns 0 for no match, higher = better.
 * Supports the new regex field and keeps legacy mode strings working.
 */
function matchScore(entry, keyword) {
  const rawKeyword = String(keyword || '').trim();
  if (!rawKeyword || !isModeKeywordSafe(rawKeyword)) return 0;

  if (!entry.regex) return legacyModeScore(String(entry.mode || '').toLowerCase(), rawKeyword.toLowerCase());

  const regexValidation = validateModeRegex(entry.regex);
  if (!regexValidation.valid) return 0;

  try {
    const match = rawKeyword.match(new RegExp(entry.regex));
    if (!match) return 0;

    const matchedText = match[0];
    const exact = matchedText === rawKeyword ? 10000 : 0;
    const anchored = match.index === 0 ? 1000 : 0;
    return exact + anchored + matchedText.length * 100 - match.index;
  } catch {
    return 0;
  }
}

function getMatchingModeEntries(modes, keyword) {
  return modes
    .map((m, index) => ({ m, index, score: matchScore(m, keyword) }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((s) => s.m);
}

function getModePluginIds(modes, keyword) {
  const allIds = new Set();
  for (const entry of getMatchingModeEntries(modes, keyword)) {
    for (const id of entry.pluginIds || []) {
      allIds.add(id);
    }
  }
  return [...allIds];
}

router.get('/owned/:sku', async (req, res) => {
  try {
    const { sku } = req.params;
    const [row] = await Plugin.get(Plugin.allColumns, [Plugin.SKU, sku]);
    if (!row) {
      res.status(404).send({ error: 'Not found' });
      return;
    }

    res.send(row);
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

router.get('/download/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { device, package: packageName } = req.query;
    // Released versions of the app send it in the URL, where it ends up in access logs.
    const token = req.headers['x-purchase-token'] || req.query.token;
    const [row] = await Plugin.get([Plugin.ID, id]);
    if (!row) {
      res.status(404).send({ error: 'Not found' });
      return;
    }

    const clientIp = req.headers['x-forwarded-for'] || req.ip;

    const isApproved = row.status === Plugin.STATUS_APPROVED;
    const loggedInUser = row.price || !isApproved ? await getLoggedInUser(req) : null;

    // Packages that aren't approved (pending review, rejected, deleted) reach only admins and their owner.
    if (!isApproved && !loggedInUser?.isAdmin && loggedInUser?.id !== row.user_id) {
      res.status(404).send({ error: 'Not found' });
      return;
    }

    if (row.price && !loggedInUser?.isAdmin) {
      // Check for user-linked purchase (Razorpay or any provider)
      if (loggedInUser) {
        const [userOrder] = await Order.for('internal').get(
          [Order.ID, Order.TOKEN, Order.PROVIDER, Order.PACKAGE],
          [
            [Order.USER_ID, loggedInUser.id],
            [Order.PLUGIN_ID, row.id],
            [Order.STATE, Order.STATE_PURCHASED],
          ],
        );
        if (userOrder) {
          const purchaseValid = await verifyPurchase(userOrder, row);
          if (purchaseValid) {
            res.sendFile(path.resolve(__dirname, '../../data/plugins', `${id}.zip`));
            await recordDownload(id, device, clientIp, packageName || 'web');
            return;
          }
          // Purchase revoked (refunded outside our system) — cancel in DB
          await Order.update([[Order.STATE, Order.STATE_CANCELED]], [Order.ID, userOrder.id]);
          res.status(403).send({ error: 'Purchase is no longer active.' });
          return;
        }
      }

      // Fall back to token-based validation (Google Play)
      if (!token || !packageName) {
        res.status(403).send({ error: 'Forbidden' });
        return;
      }

      const [order] = await Order.for('internal').get([Order.TOKEN, token]);

      if (order && ![Order.STATE_PURCHASED, Order.STATE_PENDING].includes(Number(order.state))) {
        res.status(403).send({ error: 'Purchase not active.' });
        return;
      }

      // A token unlocks only the plugin it was recorded for, even when another plugin shares its SKU.
      if (order && String(order.plugin_id) !== String(row.id)) {
        res.status(403).send({ error: 'Forbidden' });
        return;
      }

      try {
        const purchase = await androidpublisher.purchases.products.get({
          packageName,
          productId: row.sku,
          token,
        });
        const { purchaseState } = purchase.data;
        if (![Order.STATE_PURCHASED, Order.STATE_PENDING].includes(Number(purchaseState))) {
          throw new Error('Purchase is not active');
        }

        if (!order || Number(order.state) === Order.STATE_PENDING) {
          const orderInsert = [
            [Order.TOKEN, token],
            [Order.PACKAGE, packageName],
            [Order.AMOUNT, row.price],
            [Order.PLUGIN_ID, row.id],
            [Order.STATE, Number(purchaseState)],
            [Order.PROVIDER, Order.PROVIDER_GOOGLE_PLAY],
          ];
          if (loggedInUser) {
            orderInsert.push([Order.USER_ID, loggedInUser.id]);
          }
          await saveGooglePurchase(orderInsert, purchase.data, row.id, order);
        }

        if (Number(purchaseState) !== 0) {
          throw new Error('Purchase is not active');
        }
      } catch (error) {
        const message = `Error while validating purchase: ${error.errors?.map((e) => e.message).join(', ') || error.message}`;
        res.status(403).send({ error: message });
        return;
      }
    }

    res.sendFile(path.resolve(__dirname, '../../data/plugins', `${id}.zip`));
    await recordDownload(id, device, clientIp, packageName);
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

// Lets admins grab the live zip for review without touching download counts.
router.get('/zip/:id', pluginAdminLimiter, async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user?.isAdmin) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const [plugin] = await Plugin.get([Plugin.ID, Plugin.VERSION], [Plugin.ID, req.params.id]);
    const file = plugin ? livePath(plugin.id) : null;
    if (!file || !fs.existsSync(file)) {
      res.status(404).send({ error: 'This plugin has no live zip' });
      return;
    }

    res.download(file, `${plugin.id}-${plugin.version}.zip`);
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

router.get('/orders/:pluginId/:year/:month', async (req, res) => {
  try {
    const { pluginId, year, month } = req.params;
    const loggedInUser = await getWebLoggedInUser(req);
    if (!loggedInUser) {
      res.status(403).send({ error: 'Forbidden' });
      return;
    }

    const [plugin] = await Plugin.get([Plugin.ID, pluginId]);
    if (!plugin) {
      res.status(404).send({ error: 'Not found' });
      return;
    }

    const yearMonth = {
      month: Number.parseInt(month, 10),
      year: Number.parseInt(year, 10),
    };
    const monthStart = moment(yearMonth).startOf('month').format('YYYY-MM-DD');
    const nextMonthStart = moment(yearMonth).startOf('month').add(1, 'month').format('YYYY-MM-DD');

    // Like earnings, orders belong to whoever owned the plugin when they were placed, so after a transfer
    // each owner sees only their own part of the month.
    let windows = [[monthStart, nextMonthStart]];
    if (!loggedInUser.isAdmin) {
      const { whole, partial } = pluginOwnership.periods(
        loggedInUser.id,
        plugin.user_id === loggedInUser.id ? [plugin.id] : [],
        monthStart,
        nextMonthStart,
      );
      const isThis = (id) => String(id) === String(plugin.id);
      if (!whole.some(isThis)) windows = partial.filter(({ pluginId: id }) => isThis(id)).map(({ from, to }) => [from, to]);
    }
    if (!windows.length) {
      res.status(403).send({ error: 'Forbidden' });
      return;
    }

    const orders = [];
    for (const [from, to] of windows) {
      orders.push(
        ...(await Order.get(Order.minColumns, [
          [Order.PLUGIN_ID, plugin.id],
          [Order.CREATED_AT, from, '>='],
          [Order.CREATED_AT, to, '<'],
        ])),
      );
    }
    res.send(orders);
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

router.get('/check-update/:id/:version', async (req, res) => {
  try {
    const { id, version } = req.params;
    const [row] = await Plugin.get([Plugin.ID, id]);
    if (!row) {
      res.status(404).send({ error: 'Not found' });
      return;
    }

    // Only approved versions are offered to installed copies.
    res.send({
      update: row.status === Plugin.STATUS_APPROVED && isVersionGreater(row.version, version),
      version: row.version,
    });
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

router.get('/count{/:type}', async (req, res) => {
  try {
    applyCatalogCachePolicy(res);
    const iosCatalog = isIOSPluginCatalog(req);
    const { type } = req.params;
    const where = [[Plugin.STATUS, Plugin.STATUS_APPROVED]];
    if (iosCatalog || type === 'free') {
      where.push(['IFNULL(price, 0)', 0]);
    }
    if (type === 'paid') {
      where.push([Plugin.PRICE, 0, '>']);
    }

    const count = await Plugin.count(where);
    res.send({ count });
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

router.get('/description/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const [row] = await Plugin.get([Plugin.DESCRIPTION], [Plugin.ID, id]);
    if (!row) {
      res.status(404).send({ error: 'Not found' });
      return;
    }

    res.send({ description: row.description });
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

router.get('/home/list', async (req, res) => {
  try {
    applyCatalogCachePolicy(res);
    const where = [[Plugin.STATUS, Plugin.STATUS_APPROVED]];
    if (isIOSPluginCatalog(req)) where.push(['IFNULL(price, 0)', 0]);
    const [count, plugins] = await Promise.all([
      Plugin.count(where),
      Plugin.get([Plugin.ID, Plugin.NAME, Plugin.AUTHOR, Plugin.DOWNLOADS], where, {
        limit: 12,
        orderBy: LIST_ORDER.downloads,
      }),
    ]);
    res.send({ count, plugins });
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

// Transfer requests waiting for the signed-in user: ones to answer, and ones they sent.
// Before the plugin route, which would otherwise take this path as a plugin id.
router.get('/transfer-requests', async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    res.set('Cache-Control', 'private, no-store');
    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }
    // Only requests that can still be accepted: the plugin exists and the sender still owns it with an active account.
    const active = `r.status = '${PluginTransferRequest.STATUS_PENDING}' AND r.expires_at > datetime('now')
      AND p.status != ${Plugin.STATUS_DELETED} AND p.user_id = r.from_user_id
      AND EXISTS (SELECT 1 FROM user sender WHERE sender.id = r.from_user_id AND sender.role != 'deleted')`;
    const incoming = db
      .prepare(
        `SELECT r.id, r.plugin_id, r.plugin_name, r.created_at, r.expires_at, u.name AS from_name
         FROM plugin_transfer_request r JOIN user u ON u.id = r.from_user_id JOIN plugin p ON p.id = r.plugin_id
         WHERE r.to_user_id = ? AND ${active} ORDER BY r.id DESC`,
      )
      .all(user.id);
    const outgoing = db
      .prepare(
        `SELECT r.id, r.plugin_id, r.plugin_name, r.created_at, r.expires_at, u.name AS to_name, u.email AS to_email
         FROM plugin_transfer_request r JOIN user u ON u.id = r.to_user_id JOIN plugin p ON p.id = r.plugin_id
         WHERE r.from_user_id = ? AND ${active} ORDER BY r.id DESC`,
      )
      .all(user.id);
    res.send({ incoming, outgoing });
  } catch (error) {
    console.error('Error listing plugin transfer requests:', error);
    res.status(500).send({ error: 'Unable to load transfer requests.' });
  }
});

router.get('{/:pluginId}', async (req, res) => {
  try {
    applyCatalogCachePolicy(res, true);
    const iosCatalog = isIOSPluginCatalog(req);
    const { pluginId } = req.params;
    // Repeated params (`?name=a&name=b`) arrive as arrays; treat anything but a single string as absent.
    const { query } = req;
    const user = stringParam(query.user);
    const name = stringParam(query.name);
    const status = stringParam(query.status);
    const page = stringParam(query.page);
    const limit = stringParam(query.limit);
    // Installed apps request their Top rated list with this older explore parameter.
    const orderBy = stringParam(query.orderBy) || (query.explore === 'random' ? 'rating' : undefined);
    const supported_editor = stringParam(query.supported_editor);
    const owned = stringParam(query.owned);
    const price = stringParam(query.price);
    const loggedInUser = await getLoggedInUser(req);
    const isAppAdmin = loggedInUser?.isAdmin === true && loggedInUser.authType === 'app';
    const columns = Plugin.minColumns;
    const where = [];
    let userId;

    if (user) {
      const [row] = await User.get([User.ID, user]);
      if (!row) {
        res.status(404).send({ error: 'Not found' });
        return;
      }
      userId = row.id;
    }

    if (pluginId) {
      columns.push(Plugin.CHANGELOGS);
      columns.push(Plugin.CONTRIBUTORS);
      columns.push(Plugin.DESCRIPTION);
      columns.push(Plugin.AUTHOR_EMAIL);
      columns.push(Plugin.AUTHOR_GITHUB);
      columns.push(Plugin.AUTHOR_GITHUB);
      columns.push(Plugin.STATUS);
      columns.push(Plugin.STATUS_TEXT);
      where.push([Plugin.ID, pluginId]);
    } else {
      if (loggedInUser && (loggedInUser.isAdmin || loggedInUser.id === userId)) {
        columns.push(Plugin.STATUS);
        columns.push(Plugin.STATUS_TEXT);
      }

      if (loggedInUser?.isAdmin && isPluginStatusFilter(status)) {
        where.push([Plugin.STATUS, status]);
      } else if (loggedInUser && (loggedInUser.isAdmin || loggedInUser.id === userId)) {
        where.push([Plugin.STATUS, Plugin.STATUS_DELETED, '<>']);
      } else {
        where.push([Plugin.STATUS, Plugin.STATUS_APPROVED]);
      }

      if (userId) {
        where.push([Plugin.USER_ID, userId]);
      }

      if (name) {
        if (name.startsWith('mode:') && name.length > 5) {
          const modeKeyword = name.slice(5);
          const modeFile = path.resolve(__dirname, '../../data/mode-plugins.json');
          let modePluginIds = [];
          try {
            const raw = await fs.promises.readFile(modeFile, 'utf8');
            const data = JSON.parse(raw);
            const modes = data.modes || [];
            modePluginIds = getModePluginIds(modes, modeKeyword);
          } catch (err) {
            if (err.code !== 'ENOENT') {
              console.error('Failed to read mode-plugins.json:', err.message);
            }
          }
          if (modePluginIds.length) {
            where.push([Plugin.ID, modePluginIds, 'IN']);
          } else {
            where.push([1, 2]);
          }
        } else {
          where.push(...pluginSearchWhere(name));
        }
      }

      if (owned === 'true') {
        if (!loggedInUser) {
          res.status(401).send({ error: 'Unauthorized' });
          return;
        }
        const ownedOrders = await Order.for('internal').get(
          [Order.PLUGIN_ID],
          [
            [Order.USER_ID, loggedInUser.id],
            [Order.STATE, Order.STATE_PURCHASED],
          ],
        );
        if (!ownedOrders.length) {
          res.send([]);
          return;
        }
        where.push([Plugin.ID, ownedOrders.map((o) => String(o.plugin_id)), 'IN']);
      }

      if ((iosCatalog && owned !== 'true') || price === 'free') {
        where.push(['IFNULL(price, 0)', 0]);
      }
      if (price === 'paid') {
        where.push(['IFNULL(price, 0)', 0, '>']);
      }

      const origin = req.headers.origin || req.headers.referer;
      const allowAllEditors = Boolean(origin?.startsWith(process.env.HOST));

      if (supported_editor && ['ace', 'cm', 'all'].includes(supported_editor)) {
        where.push([Plugin.SUPPORTED_EDITOR, supported_editor]);

        if (supported_editor !== 'all') {
          where.push('OR', [Plugin.SUPPORTED_EDITOR, 'all']);
        }
      } else if (!supported_editor && !allowAllEditors) {
        where.push([Plugin.SUPPORTED_EDITOR, 'all'], 'OR', [Plugin.SUPPORTED_EDITOR, 'cm']);
      }
    }

    const options = {
      page: positiveInt(page),
      limit: positiveInt(limit),
      orderBy: Object.hasOwn(LIST_ORDER, orderBy) ? LIST_ORDER[orderBy] : LIST_ORDER.popular,
    };

    // A search in the default order shows the closest matches first; other orders are kept as asked.
    if (!pluginId && name?.trim() && !name.startsWith('mode:') && options.orderBy === LIST_ORDER.popular) {
      const rank = pluginSearchRank(name);
      options.orderBy = [...rank.orderBy, ...options.orderBy];
      options.orderValues = rank.values;
    } else if (!pluginId && !name && loggedInUser?.isAdmin && !isAppAdmin) {
      // New plugins have no downloads or votes, so admins would only find those to review after all others.
      options.orderBy = [`status = ${Plugin.STATUS_PENDING} DESC`, ...options.orderBy];
    }

    const rows = await Plugin.get(columns, where, options);
    const currency = detectUserCurrency(req);
    const paidPluginIds = rows.filter((r) => r.price).map((r) => r.id);
    let ownedIds = new Set();

    if (loggedInUser && !isAppAdmin) {
      if (paidPluginIds.length) {
        const ownedOrders = await Order.for('internal').get(
          [Order.PLUGIN_ID],
          [
            [Order.USER_ID, loggedInUser.id],
            [Order.PLUGIN_ID, paidPluginIds, 'IN'],
            [Order.STATE, Order.STATE_PURCHASED],
          ],
        );
        ownedIds = new Set(ownedOrders.map((o) => String(o.plugin_id)));
      }
    }

    for (const row of rows) {
      if (row.price) {
        const converted = await convertPrice(row.price, currency.code);
        row.price = formatAmount(converted.amount, converted.currency);
        row.currency = converted.currency;
        row.currencySymbol = converted.symbol;
      }

      row.owned = isAppAdmin || !row.price || ownedIds.has(String(row.id));
    }

    if (pluginId) {
      const row = rows[0];
      const isOwner = loggedInUser && loggedInUser.id === row?.user_id;
      if (!row || (iosCatalog && row.price && !row.owned && !isOwner)) {
        res.status(404).send({ error: 'Not found' });
        return;
      }

      if (row.status === Plugin.STATUS_DELETED && !loggedInUser?.isAdmin) {
        res.status(404).send({ error: 'Not found' });
        return;
      }

      if (row.status !== Plugin.STATUS_APPROVED && !loggedInUser?.isAdmin && !isOwner) {
        res.status(404).send({ error: 'Not found' });
        return;
      }

      if (!loggedInUser?.isAdmin && !isOwner) {
        row.status = undefined;
        row.status_text = undefined;
      }

      res.send(row);
      return;
    }

    res.send(rows);
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

router.post('/refund', async (_req, res) => {
  res.send({ refer: 'https://pay.google.com' });
});

router.post('/order', async (req, res) => {
  try {
    const loggedInUser = await getLoggedInUser(req);
    const { id, token, package: packageName } = req.body;
    const [plugin] = await Plugin.get([Plugin.ID, id]);
    if (!plugin) {
      res.status(404).send({ error: 'Not found' });
      return;
    }

    if (!token || !packageName) {
      res.status(400).send({ error: 'Token and package name missing.' });
      return;
    }

    const [order] = await Order.for('internal').get([Order.TOKEN, token]);
    if (order && Number(order.state) !== Order.STATE_PENDING) {
      res.status(400).send({ error: 'Order already exists.' });
      return;
    }

    try {
      const purchase = await androidpublisher.purchases.products.get({
        packageName,
        productId: plugin.sku,
        token,
      });

      const { price } = plugin;
      const state = Number(purchase.data.purchaseState);
      if (![Order.STATE_PURCHASED, Order.STATE_PENDING].includes(state)) throw new Error('Purchase is not active.');

      const orderInsert = [
        [Order.PLUGIN_ID, id],
        [Order.TOKEN, token],
        [Order.PACKAGE, packageName],
        [Order.AMOUNT, price],
        [Order.STATE, purchase.data.purchaseState],
        [Order.PROVIDER, Order.PROVIDER_GOOGLE_PLAY],
      ];
      // Link to user account if logged in (enables cross-platform sync)
      if (loggedInUser) {
        orderInsert.push([Order.USER_ID, loggedInUser.id]);
      }
      await saveGooglePurchase(orderInsert, purchase.data, id, order);
      if (state === Order.STATE_PENDING) {
        res.send({ success: true, pending: true, message: 'Payment is pending.' });
        return;
      }
      res.send({ success: 'Order saved.' });
    } catch (error) {
      const message = `Error while validating purchase: ${error.errors?.map((e) => e.message).join(', ') || error.message}`;
      res.status(403).send({ error: message });
    }
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

router.post('/', pluginUploadLimiter, async (req, res) => {
  try {
    const apiKey = await getApiKeyAuth(req);
    if (apiKey?.error) {
      res.status(apiKey.status).send({ error: apiKey.error });
      return;
    }
    if (apiKey && !hasScope(apiKey.key, SCOPE_PLUGIN_CREATE)) {
      res.status(403).send({ error: 'This API key cannot submit new plugins. Create a key with the "Submit plugins" permission.' });
      return;
    }
    const user = apiKey ? apiKey.user : await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const suspended = DeveloperStatus.suspension(user.id);
    if (suspended) {
      sendRefusal(res, suspended);
      return;
    }

    const { plugin: pluginZip } = req.files || {};

    if (!pluginZip) {
      res.status(400).send({ error: 'Plugin file is required' });
      return;
    }

    const { pluginJson, icon, readme, changelogs } = await exploreZip(pluginZip.data);

    try {
      validatePlugin(pluginJson, icon, readme);
    } catch (error) {
      res.status(400).send({ error: error.message });
      return;
    }

    const pluginId = pluginJson.id.toLowerCase();
    const [row] = await Plugin.get([Plugin.ID, pluginId]);

    if (row) {
      res.status(400).send({ error: `Plugin "${pluginId}" already exists.` });
      return;
    }

    const { name, price, version, minVersionCode = -1 } = pluginJson;

    if (!VERSION_REGEX.test(version)) {
      res.status(400).send({
        error: 'Invalid version number, version should be in the format x.x.x',
      });
      return;
    }

    if (typeof minVersionCode !== 'number') {
      res.status(400).send({ error: `minVersionCode should be a number but got ${typeof minVersionCode}` });
      return;
    }

    // Pricing affects buyers and earnings, so it stays a signed-in, interactive change.
    if (apiKey && price) {
      res.status(403).send({ error: 'Paid plugins cannot be submitted with an API key. Submit it from the website.' });
      return;
    }

    if (price && (price < MIN_PRICE || price > MAX_PRICE)) {
      res.status(400).send({
        error: `Price should be between ₹${MIN_PRICE} and ₹${MAX_PRICE}`,
      });
      return;
    }

    // Checked again when it is saved; this one spares a refused submission the Play registration.
    const overLimit = DeveloperStatus.pendingLimit(user.id, pluginId);
    if (overLimit) {
      sendRefusal(res, overLimit);
      return;
    }

    const sku = getPluginSKU(pluginId);
    const insert = [
      [Plugin.ID, pluginId],
      [Plugin.NAME, name],
      [Plugin.PRICE, price],
      [Plugin.VERSION, version],
      [Plugin.USER_ID, user.id],
      [Plugin.DESCRIPTION, readme],
      [Plugin.SKU, sku],
      [Plugin.MIN_VERSION_CODE, minVersionCode],
    ];

    // Changelogs sent with the upload replace the zip's changelog file, as on updates.
    // (SQLite keeps the first of duplicate INSERT columns, so only one may be added.)
    const changelogText = req.body?.changelogs || changelogs;
    if (changelogText) {
      insert.push([Plugin.CHANGELOGS, changelogText]);
    }

    if (pluginJson.license) {
      insert.push([Plugin.LICENSE, pluginJson.license]);
    }

    if (pluginJson.contributors) {
      insert.push([Plugin.CONTRIBUTORS, JSON.stringify(pluginJson.contributors)]);
    }

    if (pluginJson.keywords) {
      insert.push([Plugin.KEYWORDS, JSON.stringify(pluginJson.keywords)]);
    }

    if (pluginJson.repository) {
      insert.push([Plugin.REPOSITORY, pluginJson.repository]);
    }

    const supportedEditor = req.body?.supported_editor && ['cm', 'all'].includes(req.body.supported_editor) ? req.body.supported_editor : 'cm';
    insert.push([Plugin.SUPPORTED_EDITOR, supportedEditor]);

    let skuErrors = [];
    // In the plugin's queue until its zip is saved, so nothing else can publish or delete it halfway.
    const refusal = await withPluginLock(pluginId, async (pluginLockHeld) => {
      // The owner check, Play registration and insert share one lock, so two ids with the same SKU can't both pass the check.
      const refused = await withSkuLock(sku, async (skuLockHeld) => {
        // The same id may have been submitted while this one waited.
        if (db.prepare('SELECT 1 FROM plugin WHERE id = ?').get(pluginId)) return `Plugin "${pluginId}" already exists.`;
        // Checked for free plugins too, since a later price change registers the same SKU.
        if (await findSkuOwner(pluginId)) return `Plugin ID "${pluginId}" can't be used. Please choose a different ID.`;

        if (price) {
          skuErrors = await registerSKU(name, pluginId, price, {
            renew() {
              skuLockHeld.renew();
              pluginLockHeld.renew();
            },
          });
          if (skuErrors.length) {
            console.error('Google Play SKU registration had errors:', skuErrors);
          }
        }

        skuLockHeld.renew();
        pluginLockHeld.renew();
        // Submissions of other plugins don't wait for these locks, so the count and the insert are one write.
        // Plugin.insert runs its SQL before it returns, so it is inside the transaction.
        let inserted;
        const limited = db
          .transaction(() => {
            const refused = DeveloperStatus.suspension(user.id) || DeveloperStatus.pendingLimit(user.id, pluginId);
            if (!refused) inserted = Plugin.insert(...insert);
            return refused;
          })
          .immediate();
        await inserted;
        return limited;
      });
      if (!refused) await savePlugin(pluginId, pluginZip.data, icon);
      return refused;
    });

    if (refusal) {
      sendRefusal(res, typeof refusal === 'string' ? { httpStatus: 400, error: refusal } : refusal);
      return;
    }

    // A key that can publish updates keeps working for the plugin it just submitted.
    let keyWarning;
    if (apiKey && hasScope(apiKey.key, SCOPE_PLUGIN_PUBLISH)) {
      let added = false;
      try {
        added = ApiKey.addPlugin(apiKey.key.id, pluginId, MAX_PLUGINS_PER_KEY);
      } catch (error) {
        console.error('Failed to add submitted plugin to API key:', error.message);
      }
      if (!added) {
        keyWarning = `This API key already covers ${MAX_PLUGINS_PER_KEY} plugins, so it can't publish updates to "${pluginId}". Create a new key that includes it.`;
      }
    }

    const response = { message: 'Plugin submitted. It is not public yet and will go live once an admin approves it.', review: true };
    if (skuErrors.length) {
      response.warning = 'Plugin created but Google Play SKU registration had errors';
      response.skuErrors = skuErrors;
    }
    if (keyWarning) {
      response.warning = response.warning ? `${response.warning}. ${keyWarning}` : keyWarning;
    }
    res.send(response);
    notifyApiKeyUse(apiKey, req, {
      subject: `New plugin "${name}" submitted with an API key`,
      summary: `${pluginLink(pluginId, name)} was submitted and is waiting for admin review.`,
    });

    // New plugins already wait for admin approval; the scan gives the reviewer evidence.
    const decision = await recordScan({
      pluginId,
      userId: user.id,
      version,
      kind: PluginScan.KIND_PUBLISH,
      status: PluginScan.STATUS_RECORDED,
      uploadPath: livePath(pluginId),
      zipBuffer: pluginZip.data,
    });
    notifyAdmins(
      'New plugin waiting for approval',
      `A new plugin <a href='https://acode.app/plugin/${pluginId}'><strong>${escapeHtml(name)}</strong></a> is waiting for approval.${apiKey ? ' It was submitted with an API key.' : ''}${scanSummaryHtml(decision)}`,
    );
  } catch (error) {
    if (error instanceof InvalidPluginZipError) {
      res.status(400).send({ error: error.message });
      return;
    }
    console.error('Error uploading plugin:', error);
    res.status(500).send({ error: 'Unable to upload plugin, please try again later, if issue persists contact support.' });
  }
});

router.put('/', pluginUploadLimiter, async (req, res) => {
  try {
    // CI can publish updates with an API key instead of a browser session.
    const apiKey = await getApiKeyAuth(req);
    if (apiKey?.error) {
      res.status(apiKey.status).send({ error: apiKey.error });
      return;
    }
    if (apiKey && !hasScope(apiKey.key, SCOPE_PLUGIN_PUBLISH)) {
      res.status(403).send({ error: 'This API key cannot publish plugins.' });
      return;
    }
    const user = apiKey ? apiKey.user : await getWebLoggedInUser(req);

    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const suspended = DeveloperStatus.suspension(user.id);
    if (suspended) {
      sendRefusal(res, suspended);
      return;
    }

    const { plugin: pluginZip } = req.files || {};

    if (!pluginZip) {
      res.status(400).send({ error: 'Plugin file is required' });
      return;
    }

    const { pluginJson, icon, readme, changelogs } = await exploreZip(pluginZip.data);

    try {
      validatePlugin(pluginJson, icon, readme);
    } catch (error) {
      res.status(400).send({ error: error.message });
      return;
    }

    const { name, price, version, minVersionCode } = pluginJson;
    const pluginId = pluginJson.id.toLowerCase();

    if (!VERSION_REGEX.test(version)) {
      res.status(400).send({
        error: 'Invalid version number, version should be in the format x.x.x',
      });
      return;
    }

    if (minVersionCode !== undefined && typeof minVersionCode !== 'number') {
      res.status(400).send({ error: `minVersionCode should be a number but got ${typeof minVersionCode}` });
      return;
    }

    // Checked up front so the Play SKU call can't fail halfway through publishing.
    if (price && (price < MIN_PRICE || price > MAX_PRICE)) {
      res.status(400).send({
        error: `Price should be between ₹${MIN_PRICE} and ₹${MAX_PRICE}`,
      });
      return;
    }

    const [row] = await Plugin.get([Plugin.ID, Plugin.USER_ID, Plugin.VERSION, Plugin.PRICE, Plugin.STATUS], [Plugin.ID, pluginId]);

    if (apiKey && !apiKey.key.plugin_ids.includes(pluginId)) {
      if (row) {
        res.status(403).send({ error: `This API key cannot publish "${pluginId}". Create a key that includes it.`, code: 'plugin_not_allowed' });
      } else {
        // `code` lets tools such as the publish Action fall back to submitting a new plugin.
        res.status(403).send({ error: `Plugin "${pluginId}" doesn't exist yet. Submit it with POST /api/plugin first.`, code: 'plugin_not_found' });
      }
      return;
    }
    // Deleted plugins can't be updated: that would publish outside the scan gate.
    if (!row || row.user_id !== user.id || row.status === Plugin.STATUS_DELETED) {
      res.status(404).send({ error: 'Plugin not found' });
      return;
    }

    // Pricing affects buyers and earnings, so it stays a signed-in, interactive change.
    const isRefusedPrice = (plugin) => apiKey && price !== undefined && (Number(price) || 0) !== (Number(plugin.price) || 0);
    if (isRefusedPrice(row)) {
      res.status(403).send({ error: PRICE_NEEDS_WEBSITE });
      return;
    }

    const updates = [[Plugin.DESCRIPTION, readme]];

    if (pluginJson.license) {
      updates.push([Plugin.LICENSE, pluginJson.license]);
    }

    if (pluginJson.contributors) {
      updates.push([Plugin.CONTRIBUTORS, JSON.stringify(pluginJson.contributors)]);
    }

    if (pluginJson.keywords) {
      updates.push([Plugin.KEYWORDS, JSON.stringify(pluginJson.keywords)]);
    }

    if (pluginJson.repository) {
      updates.push([Plugin.REPOSITORY, pluginJson.repository]);
    }

    // The app offers a plugin only to versions that can run it.
    if (minVersionCode !== undefined) {
      updates.push([Plugin.MIN_VERSION_CODE, minVersionCode]);
    }

    if (changelogs) {
      updates.push([Plugin.CHANGELOGS, changelogs]);
    }

    if (req.body?.changelogs) {
      updates.push([Plugin.CHANGELOGS, req.body.changelogs]);
    }

    if (req.body?.supported_editor && ['ace', 'cm', 'all'].includes(req.body.supported_editor)) {
      updates.push([Plugin.SUPPORTED_EDITOR, req.body.supported_editor]);
    }

    const packageChanged = version !== row.version;
    if (packageChanged) {
      if (!isVersionGreater(version, row.version)) {
        res.status(400).send({
          error: 'Version should be greater than the current version',
        });
        return;
      }
      updates.push([Plugin.VERSION, version]);
    }

    // What the status of the developer doesn't allow. A new version of a rejected plugin waits for approval again.
    const uploadRefusal = (pluginStatus) => {
      const suspended = DeveloperStatus.suspension(user.id);
      if (suspended) return suspended;
      if (packageChanged) return pluginStatus === Plugin.STATUS_REJECTED ? DeveloperStatus.pendingLimit(user.id, pluginId) : null;
      // Only new versions can be held for a review, so new details of a public plugin would skip it.
      return pluginStatus === Plugin.STATUS_APPROVED ? DeveloperStatus.unreviewedChange(user.id) : null;
    };
    const toOutcome = (error) => {
      if (error.refusal) return { denied: error.refusal };
      throw error;
    };

    // Checked and compared again under the lock: the plugin may have been deleted or transferred, or another upload may
    // have changed its version, name or price, while this one waited.
    const readCurrent = async () => {
      const [current] = await Plugin.get([Plugin.USER_ID, Plugin.VERSION, Plugin.STATUS, Plugin.NAME, Plugin.PRICE], [Plugin.ID, pluginId]);
      if (!current || current.status === Plugin.STATUS_DELETED || current.user_id !== user.id) return { refused: { missing: true } };
      if (packageChanged ? !isVersionGreater(version, current.version) : version !== current.version)
        return { refused: { conflict: current.version } };
      if (isRefusedPrice(current)) return { refused: { priceChanged: true } };
      const denied = uploadRefusal(current.status);
      if (denied) return { refused: { denied } };
      if (name !== current.name) updates.push([Plugin.NAME, name]);
      if (price !== current.price) updates.push([Plugin.PRICE, price]);
      return { current };
    };

    // Users install published plugins automatically, so new code for a published
    // plugin is scanned before it replaces the live zip. Unpublished plugins are
    // reviewed as a whole when an admin approves them.
    let outcome;
    if (packageChanged) {
      // One publish per plugin at a time: file swaps and row updates must not interleave.
      outcome = await withPluginLock(pluginId, async (lock) => {
        const { current, refused } = await readCurrent();
        if (refused) return refused;

        const live = { ...row, version: current.version };
        if (current.status === Plugin.STATUS_APPROVED) {
          return scanPublishedUpdate({ lock, row: live, user, version, name, updates, zipBuffer: pluginZip.data, icon });
        }

        // Unpublished plugins are reviewed as a whole on approval; scan exactly these
        // bytes so the reviewer has a record of them.
        const uploadPath = await writeUpload(pluginId, pluginZip.data);
        try {
          const scan = await scanUpload({ uploadPath });
          lock.renew();
          // The scan takes a while: the developer may have been suspended or have submitted other plugins meanwhile.
          const denied = uploadRefusal(current.status);
          if (denied) return { denied };
          await discardHeldUpdates(pluginId);
          const record = {
            pluginId,
            userId: user.id,
            version,
            previousVersion: current.version,
            kind: PluginScan.KIND_UPDATE,
            scan,
            decision: decideUpdate(scan),
            zipBuffer: pluginZip.data,
          };
          let resubmitted = null;
          // A plugin that is rejected only during this upload stays rejected.
          const onResubmitted =
            current.status === Plugin.STATUS_REJECTED &&
            ((reason) => {
              resubmitted = { reason, decision: record.decision };
            });
          const published = await publishWithScanRecord(record, () =>
            publishUpdate(lock, pluginId, updates, name, {
              zipFrom: uploadPath,
              icon,
              onResubmitted,
              refuse: (isResubmitted) =>
                DeveloperStatus.suspension(user.id) || (isResubmitted ? DeveloperStatus.pendingLimit(user.id, pluginId) : null),
            }),
          );
          return { held: false, skuErrors: published, resubmitted };
        } finally {
          await fs.promises.rm(uploadPath, { force: true });
        }
      }).catch(toOutcome);
    } else {
      // In the plugin's queue too, so that nothing newer is overwritten.
      outcome = await withPluginLock(pluginId, async (lock) => {
        const { refused } = await readCurrent();
        if (refused) return refused;
        return { held: false, skuErrors: await applyPluginUpdate(lock, pluginId, updates, name, uploadRefusal) };
      }).catch(toOutcome);
    }

    if (outcome.missing) {
      res.status(404).send({ error: 'Plugin not found' });
      return;
    }
    if (outcome.conflict !== undefined) {
      res.status(409).send({ error: `Version ${outcome.conflict} was uploaded in the meantime; upload a version greater than it.` });
      return;
    }
    if (outcome.denied) {
      sendRefusal(res, outcome.denied);
      return;
    }
    if (outcome.priceChanged) {
      res.status(403).send({ error: PRICE_NEEDS_WEBSITE });
      return;
    }

    const hidden = await hiddenReason(pluginId, row.status);
    if (outcome.held) {
      res.send({
        message: `Version ${version} was submitted for review${hidden ? `. ${hidden}` : ' and will go live once an admin approves it.'}`,
        review: true,
        reasons: outcome.decision.reasons,
      });
      notifyHeldUpdate({ pluginId, name, version, user, decision: outcome.decision, apiKeyHtml: apiKey ? apiKeyUseHtml(apiKey, req) : '' });
      return;
    }

    const { skuErrors } = outcome;
    // `review` tells the website and the publish Action that the plugin is not live.
    const response = hidden ? { message: `The update was saved. ${hidden}`, review: true } : { message: 'Plugin updated successfully' };
    const warnings = [];
    if (!packageChanged) {
      warnings.push(`Version ${version} was uploaded before, so only the details were updated. Raise the version to publish new code.`);
    }
    if (skuErrors.length) {
      warnings.push('Price updated on website but Google Play SKU sync had errors');
      response.skuErrors = skuErrors;
      console.error('Google Play SKU registration had errors:', skuErrors);
    }
    if (warnings.length) response.warning = warnings.join(' ');
    res.send(response);
    if (outcome.resubmitted) {
      const { reason, decision } = outcome.resubmitted;
      notifyAdmins(
        'Rejected plugin waiting for approval again',
        `Version ${escapeHtml(version)} of ${pluginLink(pluginId, name)} was uploaded after a rejection and is waiting for approval.${
          reason ? `<br><em><strong>Rejected before because</strong> ${escapeHtml(reason)}</em>` : ''
        }${scanSummaryHtml(decision)}`,
      );
    }
    notifyApiKeyUse(
      apiKey,
      req,
      packageChanged
        ? {
            subject: `"${name}" ${version} ${hidden ? 'uploaded' : 'published'} with an API key`,
            summary: `Version ${escapeHtml(version)} of ${pluginLink(pluginId, name)} was ${hidden ? `uploaded. ${hidden}` : 'published.'}`,
          }
        : { subject: `"${name}" updated with an API key`, summary: `The details of ${pluginLink(pluginId, name)} were updated.` },
    );
  } catch (error) {
    if (error instanceof InvalidPluginZipError) {
      res.status(400).send({ error: error.message });
      return;
    }
    console.error('Error updating plugin:', error);
    if (!res.headersSent) {
      res.status(500).send({ error: 'Unable to update plugin, please try again later, if issue persists contact support.' });
    }
  }
});

router.get('/scans/pending', async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user?.isAdmin) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const rows = await PluginScan.get([PluginScan.STATUS, PluginScan.STATUS_PENDING], { orderBy: 'id ASC', limit: 200 });
    const ids = [...new Set(rows.map((row) => row.plugin_id))];
    const plugins = ids.length ? await Plugin.get([Plugin.ID, Plugin.NAME, Plugin.AUTHOR], [Plugin.ID, ids], { limit: ids.length }) : [];
    const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));

    res.send(
      rows.map((row) => ({
        ...presentScan(row, { isAdmin: true }),
        pluginName: byId.get(row.plugin_id)?.name || row.plugin_id,
        author: byId.get(row.plugin_id)?.author || '',
      })),
    );
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

// Lets admins inspect a held update's staged zip before approving it.
router.get('/scans/:scanId/zip', pluginAdminLimiter, async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user?.isAdmin) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const [scan] = await PluginScan.get([PluginScan.ID, Number(req.params.scanId)]);
    const file = scan?.status === PluginScan.STATUS_PENDING && scan.zip_sha256 ? stagedZipPath(scan.plugin_id, scan.zip_sha256) : null;
    if (!file || !fs.existsSync(file)) {
      res.status(404).send({ error: 'No staged zip found for this scan' });
      return;
    }

    res.download(file, `${scan.plugin_id}-${scan.version}.zip`);
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

router.get('/:id/scans', pluginScanReadLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const [plugin] = await Plugin.get([Plugin.ID, Plugin.USER_ID], [Plugin.ID, id]);
    if (!plugin || (!user.isAdmin && plugin.user_id !== user.id)) {
      res.status(404).send({ error: 'Not found' });
      return;
    }

    const columns = user.isAdmin ? ['*'] : PluginScan.summaryColumns;
    const rows = await PluginScan.get(columns, [PluginScan.PLUGIN_ID, id], { orderBy: 'id DESC', limit: 10 });
    // Looked up on its own: rescans can push a held update out of the capped history.
    const pending = db
      .prepare(`SELECT ${columns.join(', ')} FROM plugin_scan WHERE plugin_id = ? AND status = ? ORDER BY id DESC LIMIT 1`)
      .get(id, PluginScan.STATUS_PENDING);
    res.send({
      pending: pending ? presentScan(pending, { isAdmin: user.isAdmin }) : null,
      scans: rows.map((row) => presentScan(row, { isAdmin: user.isAdmin })),
    });
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

// Admin-triggered scan of the live zip, e.g. after a scanner or rules upgrade.
// Only records the result; it never changes the plugin or its live zip.
router.post('/:id/scans', pluginAdminLimiter, async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user?.isAdmin) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const [plugin] = await Plugin.get([Plugin.ID], [Plugin.ID, req.params.id]);
    if (!plugin) {
      res.status(404).send({ error: 'Not found' });
      return;
    }

    const result = await rescanLive(plugin.id, user.id);
    if (!result) {
      res.status(404).send({ error: 'This plugin has no live zip to scan' });
      return;
    }

    const [row] = await PluginScan.get([PluginScan.ID, result.scanId]);
    res.send(presentScan(row, { isAdmin: true }));
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

router.post('/scans/:scanId/review', pluginAdminLimiter, async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user?.isAdmin) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const { action } = req.body || {};
    const reason = String(req.body?.reason || '').trim();
    if (!['approve', 'reject'].includes(action)) {
      res.status(400).send({ error: 'Action must be approve or reject' });
      return;
    }

    const [scan] = await PluginScan.get([PluginScan.ID, Number(req.params.scanId)]);
    if (!scan || scan.status !== PluginScan.STATUS_PENDING) {
      res.status(404).send({ error: 'No pending update found for this scan' });
      return;
    }

    const pluginId = scan.plugin_id;
    const [plugin] = await Plugin.get([Plugin.ID, Plugin.NAME, Plugin.USER_ID, Plugin.VERSION, Plugin.STATUS], [Plugin.ID, pluginId]);
    if (!plugin) {
      res.status(404).send({ error: 'Plugin not found' });
      return;
    }

    // An approval holds `approving` until the publish is final, so startup recovery
    // can finish or undo it if the server stops part-way.
    const claim = action === 'approve' ? PluginScan.STATUS_APPROVING : PluginScan.STATUS_REJECTED;
    const review = [
      [PluginScan.REVIEWED_BY, user.id],
      [PluginScan.REVIEWED_AT, moment().format('YYYY-MM-DD HH:mm:ss')],
      [PluginScan.REVIEW_MESSAGE, reason || null],
    ];
    const staged = { zip: stagedZipPath(pluginId, scan.zip_sha256), icon: stagedIconPath(pluginId, scan.zip_sha256) };

    // Uploads supersede pending scans inside this same queue, and hard deletes run
    // in it too, so a review always sees a settled state: either a newer upload
    // already replaced this scan (the claim fails) or it runs after this review.
    let skuErrors = [];
    const conflict = await withPluginLock(pluginId, async (lock) => {
      if (!transitionScan(db, scan.id, PluginScan.STATUS_PENDING, claim)) {
        return 'This update was already reviewed or replaced by a newer upload.';
      }

      if (action === 'reject') {
        // The rejection is recorded; leftover staged files are only clutter.
        await discardStaged(staged).catch((error) => console.error('Failed to remove staged files:', error));
        await PluginScan.update(review, [PluginScan.ID, scan.id]);
        return null;
      }

      // Until the update is live, any failure (a full disk while copying, an unreadable
      // staged file, a database error) must put the scan back to `pending` so admins
      // can retry or reject it, rather than leaving it stuck in `approving`.
      let published = false;
      try {
        const [current] = await Plugin.get([Plugin.VERSION, Plugin.STATUS], [Plugin.ID, pluginId]);
        const stale = !current || current.status === Plugin.STATUS_DELETED || !isVersionGreater(scan.version, current.version);
        if (stale) {
          transitionScan(db, scan.id, claim, PluginScan.STATUS_SUPERSEDED);
          await PluginScan.update(review, [PluginScan.ID, scan.id]);
          await discardStaged(staged).catch((error) => console.error('Failed to remove staged files:', error));
          if (!current || current.status === Plugin.STATUS_DELETED) return 'The plugin was deleted, so this update was discarded.';
          return `The live version (${current.version}) is already newer than ${scan.version}.`;
        }

        // Publish exactly the bytes that were scanned and reviewed.
        const stagedBytes = fs.existsSync(staged.zip) ? await fs.promises.readFile(staged.zip) : null;
        if (!stagedBytes || sha256(stagedBytes) !== scan.zip_sha256) {
          transitionScan(db, scan.id, claim, PluginScan.STATUS_PENDING);
          return 'The staged zip is missing or does not match the scanned upload; reject it and ask for a new upload.';
        }

        const changes = parseChanges(scan.changes);
        const newName = changes.find(([column]) => column === Plugin.NAME)?.[1] || plugin.name;
        // Publish from a copy: the staged zip stays put until the publish is final, so a
        // failed or interrupted approval can go back to pending with nothing lost.
        const uploadPath = await writeUpload(pluginId, stagedBytes);
        try {
          const icon = fs.existsSync(staged.icon) ? (await fs.promises.readFile(staged.icon)).toString('base64') : null;
          // publishUpdate only throws before the swap or after rolling it back.
          skuErrors = await publishUpdate(lock, pluginId, changes, newName, { zipFrom: uploadPath, icon });
          published = true;
        } finally {
          await fs.promises.rm(uploadPath, { force: true }).catch((error) => console.error('Failed to remove upload copy:', error));
        }
      } catch (error) {
        // A no-op if the scan already reached a final status (e.g. superseded). Not after losing the lock:
        // the worker that took over settled the scan, and may be publishing it again.
        if (!published && error.code !== 'LOCK_LOST') transitionScan(db, scan.id, claim, PluginScan.STATUS_PENDING);
        throw error;
      }

      // The update is live. Bookkeeping failures below are logged, not reported as a
      // failed approval; startup recovery settles a scan left in `approving`.
      try {
        transitionScan(db, scan.id, claim, PluginScan.STATUS_APPROVED);
      } catch (error) {
        console.error(`Approved ${pluginId} ${scan.version} but could not mark the scan approved:`, error);
      }
      await discardStaged(staged).catch((error) => console.error('Failed to remove staged files:', error));
      await PluginScan.update(review, [PluginScan.ID, scan.id]).catch((error) => console.error('Failed to save review details:', error));
      return null;
    });

    if (conflict) {
      res.status(409).send({ error: conflict });
      return;
    }

    // The plugin itself may have been rejected since the update was uploaded. That is a decision of its own.
    const hidden = action === 'approve' ? await hiddenReason(pluginId, plugin.status) : '';
    const approved = hidden ? `was approved. ${hidden}` : 'is now live.';
    res.send({
      message: `Version ${scan.version} ${action === 'approve' ? approved : 'was rejected.'}`,
      ...(skuErrors.length && { warning: 'Google Play SKU sync had errors', skuErrors }),
    });

    notifyDeveloper(plugin.user_id, {
      subject: action === 'approve' ? 'Plugin update approved' : 'Plugin update rejected',
      html:
        action === 'approve'
          ? `Version ${escapeHtml(scan.version)} of <a href='https://acode.app/plugin/${pluginId}'><strong>${escapeHtml(plugin.name)}</strong></a> was approved${hidden ? `. ${hidden}` : ' and is now available.'}`
          : `Version ${escapeHtml(scan.version)} of <a href='https://acode.app/plugin/${pluginId}'><strong>${escapeHtml(plugin.name)}</strong></a> was rejected after review.${
              reason ? `<br><em><strong>Reason</strong> ${escapeHtml(reason)}</em>` : ''
            }`,
    });
  } catch (error) {
    console.error('Error reviewing plugin update:', error);
    if (!res.headersSent) res.status(500).send({ error: error.message });
  }
});

router.patch('/', async (req, res) => {
  try {
    const { id, status, reason, shown } = req.body;
    const user = await getWebLoggedInUser(req);

    if (!user?.isAdmin) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    if (!id || !status) {
      res.status(400).send({ error: 'Missing required fields' });
      return;
    }
    if (!['approve', 'reject'].includes(status)) {
      res.status(400).send({ error: 'Status must be approve or reject' });
      return;
    }

    if (status === 'approve') {
      const refusal = await approvePlugin(id, shown);
      if (refusal) {
        res.status(refusal.status).send({ error: refusal.error });
        return;
      }
    } else {
      const refusal = hidePlugin(id, Plugin.STATUS_REJECTED, shown, reason);
      if (refusal) {
        res.status(refusal.status).send({ error: refusal.error });
        return;
      }
    }
    res.send({ message: 'Plugin updated successfully' });

    try {
      const [{ user_id: userId, name: pluginName, id: pluginID }] = await Plugin.get([Plugin.USER_ID, Plugin.ID, Plugin.NAME], [Plugin.ID, id]);
      const [{ email, name }] = await User.get([User.EMAIL, User.NAME], [User.ID, userId]);
      const subject = status === 'approve' ? 'Plugin Approved' : 'Plugin Rejected';
      let message = `Your ${pluginLink(pluginID, pluginName)} plugin for Acode editor`;

      if (status === 'approve') {
        message += ' has been approved, and is now available on the plugin store.';
      } else {
        message += ' has been rejected.';
        if (reason) {
          message += `<br><em><strong>Reason</strong> ${escapeHtml(reason)}</em>`;
        }
      }

      sendEmail(email, name, subject, message);
    } catch (error) {
      // eslint-disable-next-line no-console
      console.log(error);
    }
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

router.patch('/:id/supported-editor', async (req, res) => {
  try {
    const { id } = req.params;
    const { supported_editor } = req.body;

    if (!['cm', 'all'].includes(supported_editor)) {
      res.status(400).send({ error: 'Invalid editor type. Must be cm or all' });
      return;
    }
    const user = await getWebLoggedInUser(req);

    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    if (!id || !supported_editor) {
      res.status(400).send({ error: 'Missing required fields' });
      return;
    }

    const [plugin] = await Plugin.get([Plugin.ID, Plugin.USER_ID, Plugin.STATUS], [Plugin.ID, id]);
    if (!plugin || plugin.user_id !== user.id) {
      res.status(404).send({ error: 'Plugin not found' });
      return;
    }
    const refusal = plugin.status === Plugin.STATUS_APPROVED ? DeveloperStatus.unreviewedChange(user.id) : DeveloperStatus.suspension(user.id);
    if (refusal) {
      sendRefusal(res, refusal);
      return;
    }

    // Only while it's still theirs; a transfer may have completed since the check above.
    const { changes } = db.prepare('UPDATE plugin SET supported_editor = ? WHERE id = ? AND user_id = ?').run(supported_editor, plugin.id, user.id);
    if (!changes) {
      res.status(404).send({ error: 'Plugin not found' });
      return;
    }
    res.send({ message: 'Plugin updated successfully' });
  } catch (error) {
    console.error('Error updating plugin supported editor:', error);
    res.status(500).send({ error: error.message });
  }
});

// Asks another account to take over a plugin. Nothing moves until the new owner accepts the request,
// so a mistyped address or a stolen session cannot hand a plugin to someone who never asked for it.
router.post('/:id/transfer', pluginTransferLimiter, async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const { id } = req.params;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
    if (req.body?.agreed !== true) {
      res.status(400).send({ error: 'You must accept the transfer agreement.' });
      return;
    }
    if (!email) {
      res.status(400).send({ error: 'Enter the email address of the new owner.' });
      return;
    }

    const plugin = db.prepare('SELECT id, name, user_id, status FROM plugin WHERE id = ?').get(id);
    if (!plugin || plugin.user_id !== user.id || plugin.status === Plugin.STATUS_DELETED) {
      res.status(404).send({ error: 'Plugin not found' });
      return;
    }

    // The new owner would publish updates without the review, so the plugin stays with a restricted developer.
    const restricted = DeveloperStatus.transferRefusal(user.id);
    if (restricted) {
      sendRefusal(res, restricted);
      return;
    }

    // Every check that doesn't depend on the address comes before looking it up. Otherwise a blocked plugin
    // would answer differently for registered and unknown addresses without sending or counting anything.
    if (hasWaitingUpdate(plugin.id)) {
      res.status(409).send({ error: WAITING_UPDATE_ERROR });
      return;
    }
    // Holds are per developer, so moving the plugin would let the new owner's months skip the review.
    if ((await earningsReview.list(user.id)).length) {
      res.status(409).send({ error: HELD_EARNINGS_ERROR });
      return;
    }

    // A request reveals that the address has an account and emails it, so both are capped.
    const sentToday = db
      .prepare(`SELECT COUNT(*) AS count FROM plugin_transfer_request WHERE from_user_id = ? AND created_at > datetime('now', '-1 day')`)
      .get(user.id).count;
    if (sentToday >= PluginTransferRequest.DAILY_LIMIT) {
      res.status(429).send({ error: `You can send up to ${PluginTransferRequest.DAILY_LIMIT} transfer requests in 24 hours. Try again later.` });
      return;
    }
    if (activePendingRequest(plugin.id)) {
      res.status(409).send({ error: PENDING_REQUEST_ERROR });
      return;
    }
    // Refused addresses are capped too, so the form can't be used to test emails one after another.
    const blockedUntil = PluginTransferRefusal.blockedUntil(user.id);
    if (blockedUntil) {
      const hours = Math.max(1, Math.ceil((Date.parse(`${blockedUntil.replace(' ', 'T')}Z`) - Date.now()) / 3600000));
      res.status(429).send({
        error: `Too many transfer requests to addresses that can't receive one. Check the new owner's email and try again in ${hours === 1 ? 'about an hour' : `about ${hours} hours`}.`,
      });
      return;
    }

    // One message for every unusable address, so the form never reveals whether an email has an account.
    const recipient = db.prepare(`SELECT id, name, email FROM user WHERE lower(email) = lower(?) AND role != 'deleted'`).get(email);
    if (!recipient || recipient.id === user.id) {
      PluginTransferRefusal.record(user.id);
      res.status(400).send({ error: 'This plugin cannot be transferred to that email address. Use the email of another active Acode account.' });
      return;
    }
    const declined = db
      .prepare(
        `SELECT 1 FROM plugin_transfer_request
         WHERE from_user_id = ? AND to_user_id = ? AND status = ? AND responded_at > datetime('now', ?) LIMIT 1`,
      )
      .get(user.id, recipient.id, PluginTransferRequest.STATUS_DECLINED, PluginTransferRequest.DECLINE_COOLDOWN);
    if (declined) {
      res.status(429).send({ error: 'This account recently declined a transfer from you. Try again later.' });
      return;
    }

    const outcome = db.transaction(() => {
      // An unanswered request that ran out frees the plugin for a new one.
      db.prepare(
        `UPDATE plugin_transfer_request SET status = ?, responded_at = current_timestamp
         WHERE plugin_id = ? AND status = ? AND expires_at <= datetime('now')`,
      ).run(PluginTransferRequest.STATUS_EXPIRED, plugin.id, PluginTransferRequest.STATUS_PENDING);
      const pending = db
        .prepare('SELECT 1 FROM plugin_transfer_request WHERE plugin_id = ? AND status = ?')
        .get(plugin.id, PluginTransferRequest.STATUS_PENDING);
      if (pending) return { error: 'pending' };
      const owned = db.prepare('SELECT 1 FROM plugin WHERE id = ? AND user_id = ? AND status != ?').get(plugin.id, user.id, Plugin.STATUS_DELETED);
      if (!owned) return { error: 'changed' };
      const result = db
        .prepare(
          `INSERT INTO plugin_transfer_request (plugin_id, plugin_name, from_user_id, to_user_id, agreement_version, status, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, datetime('now', ?))`,
        )
        .run(
          plugin.id,
          plugin.name,
          user.id,
          recipient.id,
          PluginTransfer.AGREEMENT_VERSION_CURRENT,
          PluginTransferRequest.STATUS_PENDING,
          PluginTransferRequest.EXPIRES_IN,
        );
      return { requestId: Number(result.lastInsertRowid) };
    })();
    if (outcome.error === 'pending') {
      res.status(409).send({ error: PENDING_REQUEST_ERROR });
      return;
    }
    if (outcome.error) {
      res.status(409).send({ error: 'Plugin ownership changed. Reload and try again.' });
      return;
    }

    res.send({ message: 'Transfer request sent', requestId: outcome.requestId });

    const link = pluginEmailLink(plugin);
    const days = PluginTransferRequest.EXPIRES_IN_DAYS;
    sendTransferEmails([
      [
        user,
        'Plugin transfer request sent',
        `You asked to transfer ownership of your ${link} plugin to ${escapeHtml(recipient.name || recipient.email)}.
<p>Nothing changes until they accept the request, which they can do for the next ${days} days. Until then you still own the plugin, and you can cancel the request from <a href='${SITE_URL}/profile'>your profile</a>.</p>`,
      ],
      [
        recipient,
        'Accept a plugin transfer',
        `${escapeHtml(user.name || user.email)} wants to transfer ownership of the ${link} plugin to your Acode account.
<p><a href='${SITE_URL}/profile?transfer=${outcome.requestId}'><strong>Review and accept the transfer</strong></a></p>
<p>The request expires in ${days} days. If you don't know the sender or don't want the plugin, decline it or ignore this email. Nothing changes unless you accept.</p>`,
      ],
    ]);
  } catch (error) {
    console.error('Error requesting plugin transfer:', error);
    if (!res.headersSent) res.status(500).send({ error: 'Unable to send the transfer request.' });
  }
});

router.post('/transfer-requests/:requestId/:action', pluginTransferLimiter, async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const { action } = req.params;
    const requestId = positiveInt(req.params.requestId);
    if (!['accept', 'decline', 'cancel'].includes(action) || !requestId) {
      res.status(404).send({ error: 'Not found' });
      return;
    }

    // The new owner answers a request; the owner who sent it can only withdraw it.
    const request = activeTransferRequest(requestId);
    const allowed = request && (action === 'cancel' ? request.from_user_id === user.id : request.to_user_id === user.id);
    if (!allowed) {
      res.status(404).send({ error: 'This transfer request was not found or is no longer waiting.' });
      return;
    }

    const parties = transferParties(request);
    let link = pluginEmailLink({ id: request.plugin_id, name: request.plugin_name });

    if (action !== 'accept') {
      const status = action === 'cancel' ? PluginTransferRequest.STATUS_CANCELLED : PluginTransferRequest.STATUS_DECLINED;
      const result = db
        .prepare('UPDATE plugin_transfer_request SET status = ?, responded_at = current_timestamp WHERE id = ? AND status = ?')
        .run(status, request.id, PluginTransferRequest.STATUS_PENDING);
      if (result.changes !== 1) {
        res.status(409).send({ error: 'This transfer request was already answered. Reload and try again.' });
        return;
      }
      res.send({ message: action === 'cancel' ? 'Transfer request cancelled' : 'Transfer request declined' });
      if (action === 'cancel') {
        sendTransferEmails([
          [parties.to, 'Plugin transfer cancelled', `${escapeHtml(parties.fromName)} cancelled the request to transfer the ${link} plugin to you.`],
        ]);
      } else {
        sendTransferEmails([
          [parties.from, 'Plugin transfer declined', `${escapeHtml(parties.toName)} declined the transfer of your ${link} plugin. You still own it.`],
        ]);
      }
      return;
    }

    // In the plugin's queue, so a publish or review of the old owner's upload cannot run alongside it.
    const outcome = await withPluginLock(request.plugin_id, async () => {
      // An update the old owner uploaded would otherwise go live under the new owner.
      if (hasWaitingUpdate(request.plugin_id)) return 'waiting';
      if ((await earningsReview.list(request.from_user_id)).length) return 'held';

      return db
        .transaction(() => {
          // Checked in the transaction, so a run in another worker can't start in between. A run reads ownership
          // per developer, and a move in the middle of it could pay a share twice or not at all.
          if (updateEarnings.isRunning()) return 'earnings-run';
          if (!activeTransferRequest(request.id)) return 'answered';
          // The owner may have been limited or suspended after they sent the request.
          if (DeveloperStatus.transferRefusal(request.from_user_id)) return 'restricted';
          // Conditional on the sender still owning it, and the record is written in the same transaction,
          // so history never misses a move and a plugin can never move twice.
          const moved = db
            .prepare(
              `UPDATE plugin SET user_id = ? WHERE id = ? AND user_id = ? AND status != ?
               AND EXISTS (SELECT 1 FROM user WHERE id = ? AND role != 'deleted')`,
            )
            .run(request.to_user_id, request.plugin_id, request.from_user_id, Plugin.STATUS_DELETED, request.from_user_id);
          if (moved.changes !== 1) {
            db.prepare('UPDATE plugin_transfer_request SET status = ?, responded_at = current_timestamp WHERE id = ?').run(
              PluginTransferRequest.STATUS_CANCELLED,
              request.id,
            );
            return 'invalid';
          }
          // The name at the moment it moved, which may differ from when the request was sent.
          const { name } = db.prepare('SELECT name FROM plugin WHERE id = ?').get(request.plugin_id);
          // The completion emails name it as it is now, too.
          link = pluginEmailLink({ id: request.plugin_id, name });
          db.prepare('INSERT INTO plugin_transfer (plugin_id, plugin_name, from_user_id, to_user_id, agreement_version) VALUES (?, ?, ?, ?, ?)').run(
            request.plugin_id,
            name,
            request.from_user_id,
            request.to_user_id,
            request.agreement_version,
          );
          db.prepare('UPDATE plugin_transfer_request SET status = ?, responded_at = current_timestamp WHERE id = ?').run(
            PluginTransferRequest.STATUS_ACCEPTED,
            request.id,
          );
          return 'done';
        })
        .immediate();
    });

    if (outcome === 'waiting') {
      res.status(409).send({ error: 'This plugin has an update waiting for review. Accept the transfer after the update is reviewed.' });
      return;
    }
    if (outcome === 'restricted') {
      // Why is between the owner and the admins.
      sendRefusal(res, { httpStatus: 409, code: 'transfer_restricted', error: "The current owner can't transfer plugins at the moment." });
      return;
    }
    if (outcome === 'held') {
      res.status(409).send({ error: 'The current owner has earnings under review. Accept the transfer after the review is complete.' });
      return;
    }
    if (outcome === 'earnings-run') {
      res.status(409).send({ error: 'Monthly earnings are being calculated. Try again in a few minutes.' });
      return;
    }
    if (outcome === 'answered') {
      res.status(409).send({ error: 'This transfer request was already answered. Reload and try again.' });
      return;
    }
    if (outcome !== 'done') {
      res.status(409).send({ error: 'This transfer can no longer be completed, because the plugin was deleted or changed owner.' });
      return;
    }

    res.send({ message: 'Plugin transferred successfully', pluginId: request.plugin_id });
    sendTransferEmails([
      [
        parties.from,
        'Plugin transfer complete',
        `${escapeHtml(parties.toName)} accepted the transfer. Your ${link} plugin now belongs to them, and you no longer own or manage it. This transfer is permanent.`,
      ],
      [
        parties.to,
        'Plugin transfer complete',
        `You are now the owner of the ${link} plugin, transferred to you by ${escapeHtml(parties.fromName)}. You can manage it from <a href='${SITE_URL}/profile'>your profile</a>.`,
      ],
    ]);
  } catch (error) {
    console.error('Error answering plugin transfer request:', error);
    if (!res.headersSent) res.status(500).send({ error: 'Unable to update the transfer request.' });
  }
});

const PENDING_REQUEST_ERROR = 'This plugin already has a transfer request waiting. Cancel it from your profile to send a new one.';
const HELD_EARNINGS_ERROR = 'Your earnings are under review. Send the transfer after the review is complete.';
const WAITING_UPDATE_ERROR = 'This plugin has an update waiting for review. Transfer it after the update is reviewed.';
const SITE_URL = 'https://acode.app';

function hasWaitingUpdate(pluginId) {
  return Boolean(
    db
      .prepare('SELECT 1 FROM plugin_scan WHERE plugin_id = ? AND status IN (?, ?, ?) LIMIT 1')
      .get(pluginId, PluginScan.STATUS_PENDING, PluginScan.STATUS_APPROVING, PluginScan.STATUS_PUBLISHING),
  );
}

/** Whether the plugin has a request that is still waiting for an answer and has not expired. */
function activePendingRequest(pluginId) {
  return Boolean(
    db
      .prepare(`SELECT 1 FROM plugin_transfer_request WHERE plugin_id = ? AND status = ? AND expires_at > datetime('now') LIMIT 1`)
      .get(pluginId, PluginTransferRequest.STATUS_PENDING),
  );
}

/** A request that is still waiting for an answer and has not expired. */
function activeTransferRequest(requestId) {
  return db
    .prepare(`SELECT * FROM plugin_transfer_request WHERE id = ? AND status = ? AND expires_at > datetime('now')`)
    .get(requestId, PluginTransferRequest.STATUS_PENDING);
}

function transferParties(request) {
  const select = db.prepare('SELECT id, name, email FROM user WHERE id = ?');
  const from = select.get(request.from_user_id);
  const to = select.get(request.to_user_id);
  return { from, to, fromName: from?.name || from?.email || 'The owner', toName: to?.name || to?.email || 'The new owner' };
}

function pluginEmailLink(plugin) {
  return `<a href='${SITE_URL}/plugin/${encodeURIComponent(plugin.id)}'><strong>${escapeHtml(plugin.name || plugin.id)}</strong></a>`;
}

/**
 * Sends after the response, so a mail failure never undoes or hides a finished change.
 * @param {Array<[{email: string, name: string} | undefined, string, string]>} messages recipient, subject, HTML
 */
function sendTransferEmails(messages) {
  const sent = messages.filter(([to]) => to?.email);
  Promise.allSettled(sent.map(([to, subject, html]) => sendEmail(to.email, to.name, subject, html)))
    .then((results) => {
      for (const [index, result] of results.entries()) {
        if (result.status !== 'rejected') continue;
        // SMTP errors often quote the recipient, so only the subject (which step) and the error code are logged.
        const { code, responseCode } = result.reason || {};
        console.error('Plugin transfer email "%s" failed: %s', sent[index][1], [code, responseCode].filter(Boolean).join(' ') || 'unknown error');
      }
    })
    .catch(() => {});
}

router.delete('/:id', pluginAdminLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    const user = await getWebLoggedInUser(req);
    const { mode } = req.query;

    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    if (mode === 'hard' && user.isAdmin) {
      // File paths use the stored id, never the raw URL parameter.
      const [plugin] = await Plugin.get([Plugin.ID], [Plugin.ID, id]);
      if (!plugin) {
        res.status(404).send({ error: 'Plugin not found' });
        return;
      }
      const pluginId = plugin.id;
      // In the plugin's queue, so it can't interleave with a publish or review.
      await withPluginLock(pluginId, async (lock) => {
        await Plugin.deletePermanently([Plugin.ID, pluginId]);
        await PluginScan.delete([PluginScan.PLUGIN_ID, pluginId]);
        // A waiting request must not carry over to a different plugin later published under the same id.
        db.prepare('UPDATE plugin_transfer_request SET status = ?, responded_at = current_timestamp WHERE plugin_id = ? AND status = ?').run(
          PluginTransferRequest.STATUS_CANCELLED,
          pluginId,
          PluginTransferRequest.STATUS_PENDING,
        );
        try {
          await discardAllStaged(lock, pluginId);
          // The rows are gone, so without the lock these may be the files of a new plugin with the same id.
          lock.renew();
          fs.unlinkSync(livePath(pluginId));
          fs.unlinkSync(liveIconPath(pluginId));
        } catch (error) {
          if (error.code === 'LOCK_LOST') throw error;
          // eslint-disable-next-line no-console
          console.log(error);
        }
      });
      res.send({ message: 'Plugin deleted successfully' });
      return;
    }

    const [row] = await Plugin.get([Plugin.allColumns], [Plugin.ID, id]);
    if (!row || row.user_id !== user.id) {
      res.status(404).send({ error: 'Plugin not found' });
      return;
    }

    // Only while it's still theirs; a transfer may have completed since the check above.
    const { changes } = db.prepare('UPDATE plugin SET status = ? WHERE id = ? AND user_id = ?').run(Plugin.STATUS_DELETED, row.id, user.id);
    if (!changes) {
      res.status(404).send({ error: 'Plugin not found' });
      return;
    }
    res.send({ message: 'Plugin deleted successfully' });
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

/** The uploaded file itself is wrong, so the uploader gets the reason with a 400. */
class InvalidPluginZipError extends Error {}

/** A zip can open and still have damaged contents, which only shows when a file in it is read. */
async function readZipEntry(entry, type) {
  try {
    return await entry.async(type);
  } catch {
    throw new InvalidPluginZipError(`This zip is damaged: ${entry.name} could not be read. Please create the zip again and upload it.`);
  }
}

async function exploreZip(file) {
  // Create a new JSZip instance for each request to avoid caching issues
  const zip = new JSZip();
  try {
    await zip.loadAsync(file);
  } catch {
    throw new InvalidPluginZipError('This file is not a valid zip. Please upload your plugin as a .zip file.');
  }

  const pluginJsonFile = zip.file('plugin.json');
  if (!pluginJsonFile) {
    throw new InvalidPluginZipError('Missing plugin.json file in the zip.');
  }
  const pluginJsonText = await readZipEntry(pluginJsonFile, 'string');
  let pluginJson;
  try {
    pluginJson = JSON.parse(pluginJsonText);
  } catch {
    throw new InvalidPluginZipError('plugin.json is not valid JSON.');
  }

  const iconPath = pluginJson.icon || 'icon.png';
  const iconFile = zip.file(iconPath);
  let icon = null;
  if (iconFile) {
    icon = await readZipEntry(iconFile, 'base64');
  } else if (iconPath !== 'icon.png') {
    // If custom path failed, try the default path
    const defaultIconFile = zip.file('icon.png');
    if (defaultIconFile) {
      icon = await readZipEntry(defaultIconFile, 'base64');
    }
  }

  const readmePath = pluginJson.readme || 'readme.md';
  let readmeFile = zip.file(readmePath);
  if (!readmeFile && readmePath !== 'readme.md') {
    // If custom path failed, try the default path
    readmeFile = zip.file('readme.md');
  }

  let readme = null;
  if (readmeFile) {
    const readmeContent = await readZipEntry(readmeFile, 'string');
    readme = readmeContent?.trim?.();
  }

  const changelogsPath = pluginJson.changelogs || 'changelogs.md';
  let changelogsFile = zip.file(changelogsPath);
  if (!changelogsFile && changelogsPath !== 'changelogs.md') {
    // If custom path failed, try the default path
    changelogsFile = zip.file('changelogs.md');
  }

  let changelogs = null;
  if (changelogsFile) {
    const changelogsContent = await readZipEntry(changelogsFile, 'string');
    changelogs = changelogsContent?.trim?.();
  }

  return { pluginJson, icon, readme, changelogs };
}

const PLUGINS_DIR = path.resolve(__dirname, '../../data/plugins');
const ICONS_DIR = path.resolve(__dirname, '../../data/icons');
// Held updates wait here until an admin reviews them, one file per upload.
const STAGING_DIR = path.join(PLUGINS_DIR, 'pending');

// Both locks cover all cluster workers. When both are needed, the plugin lock is taken first.
const pluginLock = createProcessLock('plugin');
// Serializes new submissions by Play SKU, since different plugin ids can derive the same one.
const withSkuLock = createProcessLock('sku');

/**
 * Run a task while no other request, in any worker, changes the plugin's zip or publishes it.
 * @template T
 * @param {string} pluginId
 * @param {(lock: import('../lib/processLock').HeldLock) => Promise<T>} task
 * @returns {Promise<T>}
 */
function withPluginLock(pluginId, task) {
  return pluginLock(pluginId, async (lock) => {
    // Publishes only run under this lock, so one that is still unfinished belongs to a worker that stopped.
    await reconcilePlugin(pluginId).catch((error) => console.error(`Could not reconcile interrupted publishes for ${pluginId}:`, error));
    return task(lock);
  });
}

/**
 * Makes a plugin public, but only as the admin has seen it. It refuses if the plugin has another version or status by now,
 * or was deleted for good and submitted again. So nobody can swap the code before an approval, and an outdated page can't
 * undo a rejection or a deletion.
 *
 * The zip changes only under the plugin lock and together with the version, so this needs the lock too. It doesn't wait for
 * it: a scan can take a minute, and after an upload the approval would be refused anyway.
 * @param {string} pluginId
 * @param {{ version: string, status_text: string, created_at: string }} shown the plugin as the page of the admin got it
 * @returns {Promise<{ status: number, error: string } | null>} why it was refused, or null once it is approved
 */
async function approvePlugin(pluginId, shown) {
  const compared = [Plugin.VERSION, Plugin.STATUS_TEXT, Plugin.CREATED_AT];
  // Not a list of ids either: where clauses take them, so one plugin would be compared and all of them approved.
  if (typeof pluginId !== 'string' || compared.some((column) => shown?.[column] === undefined)) {
    return { status: 400, error: 'This page is outdated. Reload it and try again.' };
  }

  let refusal = { status: 409, error: 'This plugin is being updated or scanned right now. Reload the page in a minute and try again.' };
  await pluginLock.ifFree(pluginId, async (lock) => {
    // Unlike in `withPluginLock`, an error ends this: the zip of an interrupted upload may still be in place.
    await reconcilePlugin(pluginId);
    const [current] = await Plugin.get([Plugin.STATUS, ...compared], [Plugin.ID, pluginId]);
    if (!current) {
      refusal = { status: 404, error: 'Plugin not found' };
      return;
    }
    lock.renew();
    // Rejecting and deleting need no lock, so the write itself checks once more that the status is still the same.
    const approved =
      compared.every((column) => current[column] === shown[column]) &&
      db
        .prepare('UPDATE plugin SET status = ?, status_change_message = NULL WHERE id = ? AND status = ?')
        .run(Plugin.STATUS_APPROVED, pluginId, current.status).changes;
    refusal = approved
      ? null
      : {
          status: 409,
          error: `This plugin has changed since you opened the page. It is at version ${current.version} and ${current.status_text} now. Reload the page and review it again.`,
        };
  });
  return refusal;
}

/**
 * Rejects or deletes a plugin, or makes it pending. It takes no lock, so that a plugin can be hidden at once, whatever has
 * changed since the page was opened. Only a deletion that the page didn't show stays, or the plugin would come back.
 * @param {string} pluginId
 * @param {number} status
 * @param {{ status_text: string }} [shown] the plugin as the page of the admin got it
 * @param {string} [reason] shown to the owner on the profile, as long as the plugin is rejected. Without one, an older reason goes.
 * @returns {{ status: number, error: string } | null} why it was refused, or null once it is done
 */
function hidePlugin(pluginId, status, shown, reason) {
  const { changes } = db
    .prepare('UPDATE plugin SET status = ?, status_change_message = ? WHERE id = ? AND (status != ? OR ?)')
    .run(status, reason || null, pluginId, Plugin.STATUS_DELETED, Number(shown?.status_text === 'deleted'));
  return changes ? null : { status: 409, error: 'This plugin was deleted since you opened the page. Reload the page.' };
}

/**
 * Why users can't see the plugin, or an empty string if it is public. Call it right before answering, because an admin
 * or the owner can hide a plugin at any time, also while its update is scanned.
 * @param {string} pluginId
 * @param {number} status the last known one, for the case that it can't be read: what was saved must not be reported as failed
 * @returns {Promise<string>}
 */
async function hiddenReason(pluginId, status) {
  let current = status;
  try {
    const [plugin] = await Plugin.get([Plugin.STATUS], [Plugin.ID, pluginId]);
    current = plugin?.status;
  } catch (error) {
    console.error(`Saved an update of ${pluginId} but could not read its status:`, error);
  }
  switch (current) {
    case Plugin.STATUS_APPROVED:
      return '';
    case Plugin.STATUS_PENDING:
      return 'The plugin is not public yet and will go live once an admin approves it.';
    case Plugin.STATUS_REJECTED:
      return 'The plugin was rejected in a review and stays hidden until an admin approves it.';
    default:
      return 'The plugin was deleted, so it is not public.';
  }
}

const livePath = (id) => fileInDir(PLUGINS_DIR, `${id}.zip`);
const liveIconPath = (id) => fileInDir(ICONS_DIR, `${id}.png`);
// Keyed by the zip's hash so a newer upload can never replace the bytes an admin is reviewing.
const stagedZipPath = (id, hash) => fileInDir(STAGING_DIR, `${id}-${hash}.zip`);
const stagedIconPath = (id, hash) => fileInDir(STAGING_DIR, `${id}-${hash}.png`);

async function savePlugin(id, zipBuffer, icon) {
  await fs.promises.writeFile(livePath(id), zipBuffer);
  await fs.promises.writeFile(liveIconPath(id), icon, 'base64');
}

/** Write an upload to a private temporary file next to the staged updates. */
async function writeUpload(pluginId, zipBuffer) {
  await fs.promises.mkdir(STAGING_DIR, { recursive: true });
  const file = fileInDir(STAGING_DIR, `${pluginId}.${crypto.randomUUID()}.upload`);
  await fs.promises.writeFile(file, zipBuffer);
  return file;
}

/**
 * Scan a new version of a published plugin against the live zip. A passing
 * update is published immediately; anything else (including a scanner
 * failure, and every update of a limited developer) is staged and recorded as a pending update for admin review.
 * @returns {Promise<{ held: boolean, decision: ReturnType<typeof decideUpdate>, skuErrors: object[] } | { denied: object }>}
 */
async function scanPublishedUpdate({ lock, row, user, version, name, updates, zipBuffer, icon }) {
  const pluginId = row.id;
  const uploadPath = await writeUpload(pluginId, zipBuffer);

  try {
    const live = livePath(pluginId);
    const scan = await scanUpload({ uploadPath, livePath: fs.existsSync(live) ? live : null });
    // Read after the scan, which takes a while, so that a change of the status counts at once.
    const restriction = DeveloperStatus.unreviewedChange(user.id);
    if (restriction?.code === 'publishing_suspended') return { denied: restriction };
    let decision = decideUpdate(scan);
    if (restriction) decision = holdForDeveloper(decision);
    const base = {
      pluginId,
      userId: user.id,
      version,
      previousVersion: row.version,
      kind: PluginScan.KIND_UPDATE,
      scan,
      zipBuffer,
    };

    lock.renew();
    await discardHeldUpdates(pluginId);
    if (!decision.hold) {
      try {
        const skuErrors = await publishWithScanRecord({ ...base, decision }, () =>
          publishUpdate(lock, pluginId, updates, name, { zipFrom: uploadPath, icon, refuse: () => DeveloperStatus.unreviewedChange(user.id) }),
        );
        return { held: false, decision, skuErrors };
      } catch (error) {
        // Limited while the price was set on Google Play: hold the update after all. The old zip is live again, and the
        // upload is back at its path.
        if (error.refusal?.code !== 'review_required') throw error;
        decision = holdForDeveloper(decision);
        lock.renew();
      }
    }

    const hash = sha256(zipBuffer);
    await fs.promises.rename(uploadPath, stagedZipPath(pluginId, hash));
    await fs.promises.writeFile(stagedIconPath(pluginId, hash), icon, 'base64');
    await insertScan({ ...base, decision, status: PluginScan.STATUS_PENDING, changes: serializeChanges(updates) });
    return { held: true, decision, skuErrors: [] };
  } finally {
    await fs.promises.rm(uploadPath, { force: true });
  }
}

/** Updates of limited developers wait for a review, whatever the scan says. Its recommendation is kept for the admins. */
function holdForDeveloper(decision) {
  return { ...decision, hold: true, reasons: [...decision.reasons, 'Every update of this developer needs a review'] };
}

/** An upload replaces the older updates that still wait for a review, whatever becomes of it. Call it under the plugin's lock. */
async function discardHeldUpdates(pluginId) {
  for (const { zip_sha256: hash } of supersedePendingScans(db, pluginId)) {
    if (hash) await discardStaged({ zip: stagedZipPath(pluginId, hash), icon: stagedIconPath(pluginId, hash) });
  }
}

/**
 * Make a new zip live together with its plugin changes. The Play SKU call
 * (remote, can throw) runs before anything local changes, and the old zip is
 * restored if the database update fails, so live code and metadata never drift.
 * @param {import('../lib/processLock').HeldLock} lock the plugin's lock
 * @param {string} pluginId
 * @param {Array<[string, any]>} updates
 * @param {string} name plugin name to register the SKU under
 * @param {{ zipFrom: string, icon?: string, iconFrom?: string, onResubmitted?: false | ((reason: string | null) => void),
 *   refuse?: (isResubmitted: boolean) => import('../entities/developerStatus').Refusal | null }} source
 *   `onResubmitted` makes a rejected plugin pending again and gets the reason of the rejection. `refuse` is asked in the
 *   write that saves the update. If it refuses, the old zip is restored, and the thrown error has the `refusal`
 */
async function publishUpdate(lock, pluginId, updates, name, { zipFrom, icon, iconFrom, onResubmitted, refuse }) {
  const skuErrors = await registerPriceChange(lock, pluginId, updates, name);
  lock.renew();
  await replaceWithRollback({
    livePath: livePath(pluginId),
    backupPath: fileInDir(PLUGINS_DIR, `${pluginId}.${Date.now()}.${crypto.randomUUID()}.previous`),
    fromPath: zipFrom,
    commit: async () => {
      lock.renew();
      // An UPDATE on a missing row "succeeds" with zero changes; refuse instead,
      // so the zip swap is rolled back rather than left without a plugin record.
      if (!db.prepare('SELECT 1 FROM plugin WHERE id = ?').get(pluginId)) {
        throw new Error(`Plugin ${pluginId} no longer exists`);
      }
      // A fixed version of a rejected plugin goes back to the admins, in the same write as its version, so that a rejection
      // of this version stays. The reason is kept until an admin decides again.
      let rejection;
      let saved;
      // Status changes don't take the plugin's lock, so nothing may change the status between the two statements.
      // Plugin.update runs its SQL before it returns, so it is inside the transaction.
      db.transaction(() => {
        rejection =
          onResubmitted &&
          db.prepare('SELECT status_change_message AS reason FROM plugin WHERE id = ? AND status = ?').get(pluginId, Plugin.STATUS_REJECTED);
        // Uploads of the developer's other plugins and changes of their status don't wait for this lock.
        throwRefusal(refuse?.(Boolean(rejection)));
        saved = Plugin.update(rejection ? [...updates, [Plugin.STATUS, Plugin.STATUS_PENDING]] : updates, [Plugin.ID, pluginId]);
      }).immediate();
      await saved;
      if (rejection) onResubmitted(rejection.reason);
    },
  });

  // The update is live at this point, so the icon must not turn it into a failure:
  // it is cosmetic, and the next upload rewrites it.
  try {
    if (iconFrom && fs.existsSync(iconFrom)) {
      await fs.promises.rename(iconFrom, liveIconPath(pluginId));
    } else if (icon) {
      await fs.promises.writeFile(liveIconPath(pluginId), icon, 'base64');
    }
  } catch (error) {
    console.error(`Published ${pluginId} but could not update its icon:`, error);
  }
  return skuErrors;
}

/** @param {import('../entities/developerStatus').Refusal | null} [refusal] */
function throwRefusal(refusal) {
  if (refusal) throw Object.assign(new Error(refusal.error), { refusal });
}

async function discardStaged({ zip, icon }) {
  await fs.promises.rm(zip, { force: true });
  await fs.promises.rm(icon, { force: true });
}

async function discardAllStaged(lock, pluginId) {
  if (!fs.existsSync(STAGING_DIR)) return;
  const pattern = stagedFilePattern(pluginId);
  for (const name of await fs.promises.readdir(STAGING_DIR)) {
    if (!pattern.test(name)) continue;
    lock.renew();
    await fs.promises.rm(fileInDir(STAGING_DIR, name), { force: true });
  }
}

const ORPHAN_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * Delete staged files no pending or approving scan refers to: leftovers from a
 * rejection or stale approval whose cleanup failed, superseded uploads, and
 * temporary copies from interrupted requests. Runs at startup and daily.
 */
async function sweepStagedFiles() {
  if (!fs.existsSync(STAGING_DIR)) return;
  const referenced = new Set(
    db
      .prepare('SELECT plugin_id, zip_sha256 FROM plugin_scan WHERE status IN (?, ?) AND zip_sha256 IS NOT NULL')
      .all(PluginScan.STATUS_PENDING, PluginScan.STATUS_APPROVING)
      .flatMap(({ plugin_id: id, zip_sha256: hash }) => [`${id}-${hash}.zip`, `${id}-${hash}.png`]),
  );
  const now = Date.now();
  const entries = [];
  for (const name of await fs.promises.readdir(STAGING_DIR)) {
    try {
      const stat = await fs.promises.stat(fileInDir(STAGING_DIR, name));
      if (stat.isFile()) entries.push({ name, ageMs: now - stat.mtimeMs });
    } catch (error) {
      console.error(`Skipping staged entry ${name}:`, error.message);
    }
  }
  for (const name of pickOrphanedStagedFiles({ entries, referenced, minAgeMs: ORPHAN_MIN_AGE_MS })) {
    await fs.promises
      .rm(fileInDir(STAGING_DIR, name), { force: true })
      .catch((error) => console.error(`Failed to remove orphaned staged file ${name}:`, error));
  }
}

/**
 * Settle scans left in `publishing` or `approving` because the server stopped
 * mid-publish (or the final status update failed). Runs at startup, before requests are served,
 * one plugin at a time: the live zip and its backups belong to the plugin, not
 * to any single scan.
 *
 * Every cluster worker runs this when it starts, so a plugin that another worker is publishing
 * right now is skipped. It is looked at again in the background once that worker is done or gone.
 * @returns {Promise<{ background: Promise<void[]> }>} `background` settles after the skipped plugins
 */
async function reconcilePublishingScans() {
  const pluginIds = db
    .prepare('SELECT DISTINCT plugin_id FROM plugin_scan WHERE status IN (?, ?)')
    .all(PluginScan.STATUS_PUBLISHING, PluginScan.STATUS_APPROVING)
    .map((row) => row.plugin_id);
  const failed = (pluginId, error) =>
    console.error(`Could not reconcile interrupted publishes for ${pluginId}; leaving them for the next start:`, error);
  const skipped = [];
  for (const pluginId of pluginIds) {
    try {
      if (!(await pluginLock.ifFree(pluginId, () => reconcilePlugin(pluginId)))) skipped.push(pluginId);
    } catch (error) {
      failed(pluginId, error);
    }
  }
  return {
    background: Promise.all(
      skipped.map((pluginId) => pluginLock(pluginId, () => reconcilePlugin(pluginId)).catch((error) => failed(pluginId, error))),
    ),
  };
}

/** Settle the plugin's interrupted publishes, if it has any. Only call it while holding the plugin's lock. */
async function reconcilePlugin(pluginId) {
  const rows = db
    .prepare('SELECT id, version, zip_sha256, status FROM plugin_scan WHERE plugin_id = ? AND status IN (?, ?) ORDER BY id')
    .all(pluginId, PluginScan.STATUS_PUBLISHING, PluginScan.STATUS_APPROVING);
  if (!rows.length) return;
  const [plugin] = await Plugin.get([Plugin.VERSION], [Plugin.ID, pluginId]);

  // A publish sets the version only in its final row update, and versions only
  // increase, so a stored version at or past a scan's means it went live.
  const isLive = (row) => plugin && (plugin.version === row.version || isVersionGreater(plugin.version, row.version));
  const published = rows.filter(isLive);
  const unpublished = rows.filter((row) => !isLive(row));
  const backups = await listBackups(pluginId);

  // Repair files before touching rows or backups: if this fails, the next start retries with everything intact.
  if (plugin) {
    const live = livePath(pluginId);
    const plan = planLiveZipRepair({
      liveHash: fs.existsSync(live) ? sha256(await fs.promises.readFile(live)) : null,
      expectedHash: expectedZipHash(pluginId, plugin.version, published),
      strayHashes: new Set(unpublished.map((row) => row.zip_sha256)),
      backups,
    });
    if (plan.action === 'stuck') throw new Error(`Cannot repair ${pluginId}: ${plan.reason}`);
    if (plan.action === 'restore') {
      await fs.promises.rename(fileInDir(PLUGINS_DIR, plan.name), live);
      console.warn(`Restored the live zip for ${pluginId} (version ${plugin.version}) from ${plan.name}.`);
    }
  }

  for (const row of published) {
    const done = row.status === PluginScan.STATUS_APPROVING ? PluginScan.STATUS_APPROVED : PluginScan.STATUS_APPLIED;
    transitionScan(db, row.id, row.status, done);
    if (row.status === PluginScan.STATUS_APPROVING && row.zip_sha256) {
      await discardStaged({ zip: stagedZipPath(pluginId, row.zip_sha256), icon: stagedIconPath(pluginId, row.zip_sha256) });
    }
  }
  for (const row of unpublished) {
    if (row.status === PluginScan.STATUS_APPROVING) {
      // The staged zip is untouched until an approval is final, so it can simply be reviewed again.
      transitionScan(db, row.id, PluginScan.STATUS_APPROVING, PluginScan.STATUS_PENDING);
    } else {
      db.prepare('DELETE FROM plugin_scan WHERE id = ? AND status = ?').run(row.id, PluginScan.STATUS_PUBLISHING);
    }
  }
  // Backups only exist during a publish; once the live zip is settled none are needed.
  for (const { name } of backups) {
    await fs.promises.rm(fileInDir(PLUGINS_DIR, name), { force: true });
  }
}

/** Hash of the zip for the plugin's recorded version, when a scan captured it. */
function expectedZipHash(pluginId, version, publishedRows) {
  const fromInterrupted = publishedRows.filter((row) => row.version === version).at(-1)?.zip_sha256;
  if (fromInterrupted) return fromInterrupted;
  const recorded = db
    .prepare(
      `SELECT zip_sha256 FROM plugin_scan
       WHERE plugin_id = ? AND version = ? AND zip_sha256 IS NOT NULL AND status IN ('applied', 'approved', 'recorded') AND kind != 'rescan'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(pluginId, version);
  return recorded?.zip_sha256 || null;
}

/** Backups of a plugin's live zip, newest first, with their hashes. */
async function listBackups(pluginId) {
  if (!fs.existsSync(PLUGINS_DIR)) return [];
  const pattern = backupFilePattern(pluginId);
  const backups = [];
  for (const name of await fs.promises.readdir(PLUGINS_DIR)) {
    const match = pattern.exec(name);
    if (!match) continue;
    const hash = sha256(await fs.promises.readFile(fileInDir(PLUGINS_DIR, name)));
    backups.push({ name, time: match[1] ? Number(match[1]) : 0, hash });
  }
  return backups.sort((a, b) => b.time - a.time);
}

/** Register the Play SKU when the price changed and is non-zero. */
async function registerPriceChange(lock, pluginId, updates, name) {
  const priceChange = updates.find(([column]) => column === Plugin.PRICE);
  return priceChange?.[1] ? registerSKU(name, pluginId, priceChange[1], lock) : [];
}

/**
 * Apply plugin column changes that don't touch the zip.
 * @param {import('../lib/processLock').HeldLock} lock the plugin's lock
 * @param {string} pluginId
 * @param {Array<[string, any]>} updates
 * @param {string} name plugin name to register the SKU under
 * @param {(status: number) => import('../entities/developerStatus').Refusal | null} refuse asked with the status of the
 *   plugin in the write that saves the changes. The thrown error has the `refusal`
 */
async function applyPluginUpdate(lock, pluginId, updates, name, refuse) {
  const skuErrors = await registerPriceChange(lock, pluginId, updates, name);
  lock.renew();
  let saved;
  // As in publishUpdate, the SQL runs before Plugin.update returns.
  db.transaction(() => {
    throwRefusal(refuse(db.prepare('SELECT status FROM plugin WHERE id = ?').get(pluginId)?.status));
    saved = Plugin.update(updates, [Plugin.ID, pluginId]);
  }).immediate();
  await saved;
  return skuErrors;
}

/**
 * Publish with a durable scan record. The record is written before anything
 * goes live (so a published version always has its scan), marked `applied`
 * once the publish succeeds, and removed if the publish fails (so a failed
 * upload never shows as published).
 * @template T
 * @param {object} record insertScan fields without `status`
 * @param {() => Promise<T>} publish
 * @returns {Promise<T>}
 */
async function publishWithScanRecord(record, publish) {
  const scanId = insertScan({ ...record, status: PluginScan.STATUS_PUBLISHING });
  let result;
  try {
    result = await publish();
  } catch (error) {
    // After losing the lock, the record is left to the worker that took over: it may still need it to repair the zip.
    if (error.code !== 'LOCK_LOST') {
      db.prepare('DELETE FROM plugin_scan WHERE id = ? AND status = ?').run(scanId, PluginScan.STATUS_PUBLISHING);
    }
    throw error;
  }
  // A single-row status change; if even this fails, the full report is still stored (as "publishing").
  try {
    transitionScan(db, scanId, PluginScan.STATUS_PUBLISHING, PluginScan.STATUS_APPLIED);
  } catch (error) {
    console.error(`Published ${record.pluginId} ${record.version} but could not mark its scan applied:`, error);
  }
  return result;
}

/**
 * Admin re-scan of a plugin's live zip, recorded as a `rescan` row. The version,
 * zip, and scan are all read under the plugin lock, so a publish can't swap the
 * zip (or the version it is recorded under) partway through.
 * @returns {Promise<{ scanId: number, decision: ReturnType<typeof decideUpdate> } | null>} null when there is no live zip
 */
function rescanLive(pluginId, userId) {
  return withPluginLock(pluginId, async () => {
    const [plugin] = await Plugin.get([Plugin.VERSION], [Plugin.ID, pluginId]);
    const live = livePath(pluginId);
    if (!plugin || !fs.existsSync(live)) return null;
    const zipBuffer = await fs.promises.readFile(live);
    const scan = await scanUpload({ uploadPath: live });
    const decision = decideUpdate(scan);
    const scanId = insertScan({
      pluginId,
      userId,
      version: plugin.version,
      kind: PluginScan.KIND_RESCAN,
      status: PluginScan.STATUS_RECORDED,
      scan,
      zipBuffer,
      decision,
    });
    return { scanId, decision };
  });
}

/** Insert a scan row and return its id. */
function insertScan({ pluginId, userId, version, previousVersion = null, kind, status, scan, zipBuffer, decision, changes = null }) {
  const fields = scanRowFields(scan, zipBuffer, decision);
  const row = {
    [PluginScan.PLUGIN_ID]: pluginId,
    [PluginScan.USER_ID]: userId,
    [PluginScan.VERSION]: version,
    [PluginScan.PREVIOUS_VERSION]: previousVersion,
    [PluginScan.KIND]: kind,
    [PluginScan.STATUS]: status,
    [PluginScan.RECOMMENDATION]: fields.recommendation,
    [PluginScan.RISK]: fields.risk,
    [PluginScan.REASONS]: fields.reasons,
    [PluginScan.ZIP_SHA256]: fields.zip_sha256,
    [PluginScan.SCANNER_VERSION]: fields.scanner_version,
    [PluginScan.RULES_VERSION]: fields.rules_version,
    [PluginScan.REPORT]: fields.report,
    [PluginScan.DIFF]: fields.diff,
    [PluginScan.CHANGES]: changes,
  };
  const columns = Object.keys(row);
  const sql = `INSERT INTO plugin_scan (${columns.join(', ')}) VALUES (${columns.map((column) => `@${column}`).join(', ')})`;
  return Number(db.prepare(sql).run(row).lastInsertRowid);
}

/**
 * Scan a zip that is already in place and record the result. Used after the
 * response is sent, so it never throws.
 */
async function recordScan({ uploadPath, ...row }) {
  try {
    const scan = await scanUpload({ uploadPath });
    const decision = decideUpdate(scan);
    await insertScan({ ...row, scan, decision });
    return decision;
  } catch (error) {
    console.error('Failed to record plugin scan:', error);
    return null;
  }
}

function scanSummaryHtml(decision) {
  if (!decision) return '<br><br>Security scan: not recorded.';
  const reasons = decision.reasons.slice(0, 5).map((reason) => `<li>${escapeHtml(reason)}</li>`);
  return `<br><br>Security scan: <strong>${escapeHtml(decision.recommendation)}</strong>${reasons.length ? `<ul>${reasons.join('')}</ul>` : ''}`;
}

function notifyAdmins(subject, html) {
  User.get([User.EMAIL, User.NAME], [User.ROLE, 'admin'])
    .then((rows) => {
      for (const row of rows) sendEmail(row.email, row.name, subject, html);
    })
    .catch((error) => console.error('Failed to notify admins:', error));
}

function notifyDeveloper(userId, { subject, html }) {
  User.get([User.EMAIL, User.NAME], [User.ID, userId])
    .then(([row]) => row && sendEmail(row.email, row.name, subject, html))
    .catch((error) => console.error('Failed to notify developer:', error));
}

function notifyHeldUpdate({ pluginId, name, version, user, decision, apiKeyHtml = '' }) {
  const link = pluginLink(pluginId, name);
  notifyAdmins(
    'Plugin update waiting for review',
    `Version ${escapeHtml(version)} of ${link} was held for a review. Review it in the admin panel (Plugin updates).${scanSummaryHtml(decision)}`,
  );
  sendEmail(
    user.email,
    user.name,
    'Plugin update submitted for review',
    `Version ${escapeHtml(version)} of ${link} needs a manual review before it goes live. You will get an email when it is reviewed.${scanSummaryHtml(decision)}${apiKeyHtml}`,
  );
}

/**
 * Emails the key owner every time a key publishes or submits, so a leaked key
 * gets noticed. Never blocks or fails the request.
 * @param {import('../lib/apiKeyAuth').ApiKeyAuth | null} apiKey
 */
function notifyApiKeyUse(apiKey, req, { subject, summary }) {
  if (!apiKey?.key) return;
  Promise.resolve()
    .then(() => sendEmail(apiKey.user.email, apiKey.user.name, subject, `<p>${summary}</p>${apiKeyUseHtml(apiKey, req)}`))
    .catch((error) => console.error('Failed to send API key use notice:', error.message));
}

function apiKeyUseHtml(apiKey, req) {
  const { name, token_prefix: prefix } = apiKey.key;
  return `<p>This was done with your API key <strong>${escapeHtml(name)}</strong> (${escapeHtml(prefix)}…) from IP address ${escapeHtml(req.ip)} at ${new Date().toUTCString()}.</p>
<p>If this wasn't you, revoke the key now at <a href='https://acode.app/api-keys'>acode.app/api-keys</a> and change your password.</p>`;
}

/** @param {{ httpStatus: number, error: string, code?: string }} refusal */
function sendRefusal(res, { httpStatus, error, code }) {
  res.status(httpStatus).send({ error, ...(code && { code }) });
}

function pluginLink(pluginId, name) {
  return `<a href='https://acode.app/plugin/${encodeURIComponent(pluginId)}'><strong>${escapeHtml(name)}</strong></a>`;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

function validatePlugin(json, icon, readmeFile) {
  if (!json) {
    throw new Error('Missing plugin.json file.');
  }

  if (!readmeFile) {
    throw new Error('Missing readme.md file.');
  }

  if (!icon) {
    throw new Error('Unable to load plugin icon: no icon was provided or the default icon (icon.png) is missing.');
  }

  const { name, version, main, license, contributors, keywords, repository } = json;
  const id = json.id.toLowerCase();

  if (!ID_REGEX.test(id) || badWords.includes(id)) {
    throw new Error(
      'Invalid plugin ID! Valid ID should start with an alphabet, should be of length 4-50 and should contain only alphanumeric characters, dot and underscore.',
    );
  }

  if (!VERSION_REGEX.test(version)) {
    throw new Error('Invalid version number, version should be in the format <major>.<minor>.<patch> (e.g. 0.0.1)');
  }

  const requiredFields = { name, version, id, main };
  const missingFields = Object.entries(requiredFields)
    .filter(([_, value]) => !value)
    .map(([key]) => key);
  if (missingFields.length) {
    throw new Error(`Missing fields in plugin.json: ${missingFields.join(', ')}`);
  }

  const sizeInBytes = 4 * Math.ceil(icon.length / 3) * 0.5624896334383812;
  const sizeInKb = sizeInBytes / 1000;
  if (icon && sizeInKb >= 50) {
    throw new Error('Icon size should be less than 50kb');
  }

  if (license) {
    const canonical = normalizeLicense(license);
    if (!canonical) {
      throw new Error(`Invalid license "${license}". Use one of: ${LICENSES.join(', ')}.`);
    }
    // Stored in its canonical spelling (e.g. `mit` -> `MIT`).
    json.license = canonical;
  }

  if (contributors) {
    const error = new Error('Contributors should be an array of {name, role, github}');
    if (!Array.isArray(contributors)) {
      throw error;
    }

    const invalidContributors = contributors.filter((contributor) => {
      for (const key in contributor) {
        if (!['role', 'github', 'name'].includes(key)) {
          return true;
        }
      }
      return false;
    });

    if (invalidContributors.length) {
      throw error;
    }
  }

  // Rendered as a link on the plugin page, so `javascript:` and friends must not get through.
  if (repository !== undefined && repository !== null && repository !== '' && !safeRepositoryUrl(repository)) {
    throw new Error('Repository should be an http(s) URL');
  }

  if (keywords) {
    const error = new Error('Keywords should be an array of string');
    if (!Array.isArray(keywords)) {
      throw error;
    }

    const invalidKeywords = keywords.filter((keyword) => typeof keyword !== 'string');
    if (invalidKeywords.length) {
      throw error;
    }
  }

  return null;
}

/**
 * Create a in-app product
 * @param {string} package
 * @param {string} name
 * @param {string} id
 * @param {number} price
 */
let cachedRegionsVersion = null;

async function getRegionPricing(price) {
  try {
    const res = await androidpublisher.monetization.convertRegionPrices({
      packageName: 'com.foxdebug.acode',
      requestBody: {
        price: {
          currencyCode: 'INR',
          units: String(Math.floor(price)),
          nanos: Math.round((price % 1) * 1000000000),
        },
      },
    });
    cachedRegionsVersion = res.data.regionVersion.version;
    return {
      version: res.data.regionVersion.version,
      regionPrices: res.data.convertedRegionPrices || {},
    };
  } catch (_) {
    if (!cachedRegionsVersion) cachedRegionsVersion = '2025/05';
    console.warn(`convertRegionPrices failed for INR ${price}, falling back to cached region version`);
    return { version: cachedRegionsVersion, regionPrices: {} };
  }
}

/**
 * Another plugin whose stored SKU matches the one `pluginId` derives. SKUs are a
 * 32-bit hash of the id, so different ids can collide and would share one Play product.
 * @param {string} pluginId
 * @returns {Promise<{ id: string } | undefined>}
 */
async function findSkuOwner(pluginId) {
  const rows = await Plugin.get([Plugin.ID], [Plugin.SKU, getPluginSKU(pluginId)]);
  return rows.find((row) => row.id !== pluginId);
}

async function registerSKU(name, id, price, lock) {
  const sku = getPluginSKU(id);
  if (!isValidPrice(price)) {
    throw new Error('Invalid price');
  }

  // Never rename or reprice a Play product that belongs to another plugin.
  if (await findSkuOwner(id)) {
    throw new Error(`SKU ${sku} belongs to another plugin`);
  }

  const regionPricing = await getRegionPricing(price);
  const errors = [];

  await register('com.foxdebug.acode');
  await register('com.foxdebug.acodefree');

  async function register(packageName) {
    try {
      let existingOptions = [];
      let isNew = false;
      try {
        const { data } = await androidpublisher.monetization.onetimeproducts.get({
          packageName,
          productId: sku,
        });
        existingOptions = data.purchaseOptions || [];
      } catch (err) {
        if (err.code !== 404) throw err;
        isNew = true;
      }

      if (isNew) {
        try {
          await androidpublisher.inappproducts.get({ packageName, sku });
          lock?.renew();
          await androidpublisher.inappproducts.delete({ packageName, sku });
        } catch (err) {
          if (err.code === 'LOCK_LOST') throw err;
          if (err.code !== 404) {
            console.warn(`Legacy product check/delete failed for ${packageName}/${sku}:`, err.message);
          }
        }
      }

      const newConfigs = Object.entries(regionPricing.regionPrices).map(([regionCode, region]) => {
        const units = Number(region.price.units) || 0;
        const nanos = region.price.nanos || 0;
        return {
          regionCode,
          availability: 'AVAILABLE',
          price: {
            currencyCode: region.price.currencyCode,
            units: String(units === 0 && nanos === 0 ? 1 : units),
            nanos: units === 0 && nanos === 0 ? 0 : nanos,
          },
        };
      });

      if (!newConfigs.length) {
        newConfigs.push({
          regionCode: 'IN',
          availability: 'AVAILABLE',
          price: {
            currencyCode: 'INR',
            units: String(Math.floor(price)),
            nanos: Math.round((price % 1) * 1000000000),
          },
        });
      }

      let purchaseOptions;
      if (existingOptions.length > 0) {
        const newConfigMap = new Map(newConfigs.map((c) => [c.regionCode, c]));
        purchaseOptions = existingOptions.map((po) => {
          const oldConfigs = po.regionalPricingAndAvailabilityConfigs || [];
          const mergedMap = new Map(oldConfigs.map((c) => [c.regionCode, c]));
          for (const [code, config] of newConfigMap) {
            mergedMap.set(code, config);
          }
          return {
            ...po,
            regionalPricingAndAvailabilityConfigs: Array.from(mergedMap.values()),
          };
        });
      } else {
        purchaseOptions = [
          {
            purchaseOptionId: 'default',
            buyOption: {},
            regionalPricingAndAvailabilityConfigs: newConfigs,
          },
        ];
      }

      // Another worker may have taken over during the reads above, and set a newer price.
      lock?.renew();
      await androidpublisher.monetization.onetimeproducts.patch({
        packageName,
        productId: sku,
        allowMissing: true,
        updateMask: 'listings,purchaseOptions',
        'regionsVersion.version': regionPricing.version,
        requestBody: {
          packageName,
          productId: sku,
          purchaseOptions,
          listings: [
            {
              languageCode: 'en-US',
              title: name,
              description: `Purchase ${name} (${id}) plugin for Acode editor`,
            },
          ],
        },
      });

      try {
        await androidpublisher.monetization.onetimeproducts.purchaseOptions.batchUpdateStates({
          packageName,
          productId: sku,
          requestBody: {
            requests: purchaseOptions.map((po) => ({
              activatePurchaseOptionRequest: {
                packageName,
                productId: sku,
                purchaseOptionId: po.purchaseOptionId,
              },
            })),
          },
        });
      } catch (err) {
        console.warn(`Activate purchase options failed for ${packageName}/${sku}: ${err.message}`);
      }
    } catch (error) {
      if (error.code === 'LOCK_LOST') throw error;
      const details = error.errors?.map(({ message: msg }) => msg).join('\n') || error.message;
      console.error(`Failed to register SKU for ${packageName}: ${details}`, error);
      errors.push({ packageName, error: details });
    }
  }

  return errors;
}

function isValidPrice(price) {
  return price > 0 && !Number.isNaN(price) && price >= MIN_PRICE && price <= MAX_PRICE;
}

/**
 * Verify a purchase is still active with the payment provider.
 * Returns true if valid, false if revoked. Falls back to true on API errors
 * so a provider outage doesn't block legitimate downloads.
 * @param {object} order - purchase_order row (id, token, provider, package)
 * @param {object} plugin - plugin row (sku)
 */
async function verifyPurchase(order, plugin) {
  try {
    if (order.provider === Order.PROVIDER_RAZORPAY) {
      const payment = await getRazorpay().payments.fetch(order.token);
      return payment.status === 'captured';
    }

    if (order.provider === Order.PROVIDER_GOOGLE_PLAY) {
      const purchase = await androidpublisher.purchases.products.get({
        packageName: order.package,
        productId: plugin.sku,
        token: order.token,
      });
      return Number(purchase.data.purchaseState) === 0;
    }

    // Unknown provider — don't trust without verification
    console.warn(`Unknown purchase provider: ${order.provider} (order=${order.id})`);
    return false;
  } catch (err) {
    // Provider API unreachable — don't block download, log for monitoring
    console.error(`Purchase verification failed (provider=${order.provider}):`, purchaseErrorReason(err));
    return true;
  }
}

function applyCatalogCachePolicy(res, personalized = false) {
  // Public counts/cards can revalidate privately; account-specific bodies must not be stored.
  res.set('Cache-Control', personalized ? 'private, no-store' : 'private, max-age=0, must-revalidate');
  res.vary('Origin');
  res.vary('Referer');
  res.vary('User-Agent');
}

/** Recognizes the app's acode://localhost and https://localhost origins, including iPad desktop UAs. */
function isIOSPluginCatalog(req) {
  const userAgent = req.headers['user-agent'] || '';
  for (const value of [req.headers.origin, req.headers.referer]) {
    if (!value || value === 'null') continue;
    let source;
    try {
      source = new URL(value);
    } catch {
      continue;
    }
    // Keep the supported app origins narrow; CSRF exemptions use different rules.
    if (source.username || source.password) return false;
    if (source.protocol === 'acode:' && source.host.toLowerCase() === 'localhost') return true;
    if (source.origin !== 'https://localhost') return false;
    return /iPhone|iPad|iPod|Macintosh/i.test(userAgent);
  }
  return false;
}

/**
 * @param {unknown} value
 * @returns {string|undefined}
 */
function stringParam(value) {
  return typeof value === 'string' ? value : undefined;
}

/**
 * @param {string} [value]
 * @returns {number|undefined} the value as a positive integer, or undefined to use the default
 */
function positiveInt(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

async function recordDownload(pluginId, device, clientIp, pkgName) {
  try {
    if (!device || !clientIp || !pkgName) return;
    const deviceCountOnIp = await Download.count([
      [Download.CLIENT_IP, clientIp],
      [Download.PLUGIN_ID, pluginId],
    ]);
    if (deviceCountOnIp < 5) {
      const [download] = await Download.get([
        [Download.PLUGIN_ID, pluginId],
        [Download.DEVICE_ID, device],
      ]);
      if (!download) {
        await Download.insert(
          [Download.PLUGIN_ID, pluginId],
          [Download.DEVICE_ID, device],
          [Download.CLIENT_IP, clientIp],
          [Download.PACKAGE_NAME, pkgName],
        );
        await Plugin.increment(Plugin.DOWNLOADS, 1, [Plugin.ID, pluginId]);
      }
    }
  } catch (error) {
    console.error('Failed to record download:', error);
  }
}

function isVersionGreater(newV, oldV) {
  const [newMajor, newMinor, newPatch] = newV.split('.').map(Number);
  const [oldMajor, oldMinor, oldPatch] = oldV.split('.').map(Number);

  if (newMajor > oldMajor) {
    return true;
  }

  if (newMajor === oldMajor && newMinor > oldMinor) {
    return true;
  }

  if (newMajor === oldMajor && newMinor === oldMinor && newPatch > oldPatch) {
    return true;
  }

  return false;
}

module.exports = router;
module.exports.registerSKU = registerSKU;
module.exports.approvePlugin = approvePlugin;
module.exports.hidePlugin = hidePlugin;
module.exports.escapeHtml = escapeHtml;
module.exports.reconcilePublishingScans = reconcilePublishingScans;
module.exports.sweepStagedFiles = sweepStagedFiles;
module.exports.isValidPrice = isValidPrice;
module.exports.isVersionGreater = isVersionGreater;
module.exports.matchScore = matchScore;
module.exports.getMatchingModeEntries = getMatchingModeEntries;
module.exports.getModePluginIds = getModePluginIds;
