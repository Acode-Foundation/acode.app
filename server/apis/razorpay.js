const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Router } = require('express');
const Entity = require('../entities/entity');
const Plugin = require('../entities/plugin');
const Order = require('../entities/purchaseOrder');
const User = require('../entities/user');
const RazorpayOrder = require('../entities/razorpayOrder');
const AppConfig = require('../entities/appConfig');
const Sponsor = require('../entities/sponsor');
const { getLoggedInUser, getWebLoggedInUser, parseDbTime, detectUserCurrency, formatAmount } = require('../lib/helpers');
const sendEmail = require('../lib/sendEmail');
const escapeHtml = require('../lib/escapeHtml');
const { REFUND_WINDOW_MS } = require('../../constants.mjs');
const getRazorpay = require('../lib/razorpay');
const { CURRENCIES, getAllCurrencies, getSubunitDigits } = require('../lib/currencyMap');
const { convertPrice } = require('../lib/exchangeRates');
const ensurePurchaseOwnership = require('../lib/ensurePurchaseOwnership');
const activateSponsor = require('../lib/activateSponsor');
const notifyRefund = require('../lib/notifyRefund');
const { decodeSponsorImage } = require('../lib/sponsorImage');
const { sponsorOrderLimiter, sponsorVerifyLimiter } = require('../lib/rateLimits');
const log = require('../lib/log')('payment');
const { safeSponsorWebsite } = require('../../shared/sponsorWebsite');

const router = Router();

/**
 * Stores the payment of an order before its purchase is saved. The order stays open until `markPaid`, so that the order
 * check (`server/lib/updateRazorpayOrders.js`) repeats what fails in between. One that is already paid stays paid.
 * @param {string} orderId
 * @param {string | null} paymentId Refunds and emails find the order by it
 * @returns {Promise<boolean>} false if the order was refunded, so that nothing may be saved for it
 */
async function recordPayment(orderId, paymentId) {
  const refundStates = [RazorpayOrder.STATUS_REFUNDING, RazorpayOrder.STATUS_REFUNDED];
  await Entity.execSql(
    `UPDATE razorpay_order SET razorpay_payment_id = COALESCE(?, razorpay_payment_id), status = CASE status WHEN ? THEN status ELSE ? END
     WHERE razorpay_order_id = ? AND status NOT IN (?, ?)`,
    [paymentId, RazorpayOrder.STATUS_PAID, RazorpayOrder.STATUS_PENDING, orderId, ...refundStates],
    RazorpayOrder,
  );
  const [order] = await RazorpayOrder.get([RazorpayOrder.STATUS], [RazorpayOrder.RAZORPAY_ORDER_ID, orderId]);
  return !refundStates.includes(order?.status);
}

/** Only after the purchase was saved. A refund can be recorded at any time meanwhile. */
async function markPaid(orderId) {
  await RazorpayOrder.update(
    [[RazorpayOrder.STATUS, RazorpayOrder.STATUS_PAID]],
    [
      [RazorpayOrder.RAZORPAY_ORDER_ID, orderId],
      [RazorpayOrder.STATUS, [RazorpayOrder.STATUS_REFUNDING, RazorpayOrder.STATUS_REFUNDED], 'NOT IN'],
    ],
  );
  const [order] = await RazorpayOrder.get(
    [RazorpayOrder.STATUS, RazorpayOrder.PRODUCT_TYPE, RazorpayOrder.RAZORPAY_PAYMENT_ID],
    [RazorpayOrder.RAZORPAY_ORDER_ID, orderId],
  );
  // refund.processed may have cancelled before there was a purchase, and not have marked the order as refunded yet. The
  // order check repeats it if this fails.
  if ([RazorpayOrder.STATUS_REFUNDING, RazorpayOrder.STATUS_REFUNDED].includes(order?.status))
    await cancelPurchase(order.product_type, order.razorpay_payment_id);
}

/** Does nothing if it is already cancelled. */
async function cancelPurchase(productType, paymentId) {
  if (productType === RazorpayOrder.PRODUCT_SPONSOR) {
    await Sponsor.update([[Sponsor.STATUS, Sponsor.STATE_CANCELED]], [Sponsor.TOKEN, paymentId]);
    return;
  }
  await Order.update(
    [
      [Order.STATE, Order.STATE_CANCELED],
      [Order.AMOUNT, 0],
    ],
    [Order.TOKEN, paymentId],
  );
  await User.update(
    [
      [User.ACODE_PRO, 0],
      [User.PRO_PURCHASE_TOKEN, null],
      [User.PRO_PURCHASED_AT, null],
    ],
    [
      [User.PRO_PURCHASE_TOKEN, paymentId],
      [User.ACODE_PRO, 1],
    ],
  );
}

/** The webhook or the order check marks it as refunded and sends the email, once Razorpay has refunded the payment. */
function markRefunding(paymentId) {
  return RazorpayOrder.update(
    [[RazorpayOrder.STATUS, RazorpayOrder.STATUS_REFUNDING]],
    [
      [RazorpayOrder.RAZORPAY_PAYMENT_ID, paymentId],
      [RazorpayOrder.STATUS, RazorpayOrder.STATUS_REFUNDED, '<>'],
    ],
  );
}

function getProductDisplayName(productType, pluginId, pluginMap) {
  if (productType === 'acode_pro') return 'Acode Pro';
  if (productType === 'sponsor') return 'Sponsor';
  if (!pluginMap) return 'Acode Pro';
  return pluginMap.get(String(pluginId)) || 'Deleted Plugin';
}

function purchaseStateToStatus(state) {
  switch (Number(state)) {
    case Order.STATE_PURCHASED:
      return 'paid';
    case Order.STATE_CANCELED:
      return 'cancelled';
    default:
      return 'created';
  }
}

/**
 * Create a Razorpay order for a plugin purchase
 * POST /api/razorpay/create-order
 * Body: { pluginId: string }
 */
router.post('/create-order', async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Please log in to purchase plugins' });
      return;
    }

    const { pluginId } = req.body;
    if (!pluginId) {
      res.status(400).send({ error: 'Plugin ID is required' });
      return;
    }

    const [plugin] = await Plugin.get([Plugin.ID, pluginId]);
    if (!plugin) {
      res.status(404).send({ error: 'Plugin not found' });
      return;
    }

    if (plugin[Plugin.STATUS] !== Plugin.STATUS_APPROVED) {
      res.status(400).send({ error: 'You can not buy this plugin, please try again later' });
      return;
    }

    if (!plugin.price || plugin.price <= 0) {
      res.status(400).send({ error: 'This plugin is free' });
      return;
    }

    const [ownedOrder] = await Order.get([
      [Order.USER_ID, user.id],
      [Order.PLUGIN_ID, plugin.id],
      [Order.STATE, Order.STATE_PURCHASED],
    ]);

    if (ownedOrder) {
      res.status(400).send({ error: 'You already own this plugin' });
      return;
    }

    const existingOrderStatuses = [
      RazorpayOrder.STATUS_CREATED,
      RazorpayOrder.STATUS_PENDING,
      RazorpayOrder.STATUS_PAID,
      RazorpayOrder.STATUS_FAILED,
      RazorpayOrder.STATUS_CANCELLED,
      RazorpayOrder.STATUS_REFUNDED,
      RazorpayOrder.STATUS_REFUNDING,
    ];

    const [existingOrder] = await RazorpayOrder.get(
      [RazorpayOrder.ID, RazorpayOrder.RAZORPAY_ORDER_ID, RazorpayOrder.STATUS, RazorpayOrder.AMOUNT, RazorpayOrder.CURRENCY],
      [
        [RazorpayOrder.USER_ID, user.id],
        [RazorpayOrder.PLUGIN_ID, plugin.id],
        [RazorpayOrder.PRODUCT_TYPE, RazorpayOrder.PRODUCT_PLUGIN],
        [RazorpayOrder.STATUS, existingOrderStatuses, 'IN'],
      ],
    );

    let reuseOrderId = null;

    const currency = detectUserCurrency(req);

    if (existingOrder) {
      if (existingOrder.status === RazorpayOrder.STATUS_PENDING) {
        res.status(409).send({ error: 'A payment is already being processed for this plugin. Please wait for it to complete.' });
        return;
      }

      if (existingOrder.status === RazorpayOrder.STATUS_PAID) {
        await ensurePurchaseOwnership(existingOrder.razorpay_order_id, null);
        res.status(400).send({ error: 'You already own this plugin' });
        return;
      }

      // REFUNDED/REFUNDING → create a fresh record (no reuse)
      if (existingOrder.status !== RazorpayOrder.STATUS_REFUNDED && existingOrder.status !== RazorpayOrder.STATUS_REFUNDING) {
        if (existingOrder.status !== RazorpayOrder.STATUS_CANCELLED && existingOrder.status !== RazorpayOrder.STATUS_FAILED) {
          await RazorpayOrder.update([[RazorpayOrder.STATUS, RazorpayOrder.STATUS_CANCELLED]], [RazorpayOrder.ID, existingOrder.id]);
        }

        reuseOrderId = existingOrder.id;
      }
    }

    const converted = await convertPrice(plugin.price, currency.code);
    const subunitMultiplier = 10 ** getSubunitDigits(converted.currency);
    const receipt = `p_${plugin.id}_${user.id}`.slice(0, 40);
    const finalAmount = Math.round(converted.amount * subunitMultiplier);
    const order = await getRazorpay().orders.create({
      amount: finalAmount,
      currency: converted.currency,
      receipt,
      notes: {
        userId: user.id,
        pluginId: plugin.id,
        pluginName: plugin.name.replace(/[\u{10000}-\u{10FFFF}]/gu, ''),
        userEmail: user.email,
        original_amount_inr: plugin.price,
        original_currency: 'INR',
        target_currency: converted.currency,
        exchange_rate: converted.rate,
      },
    });

    if (reuseOrderId) {
      try {
        await RazorpayOrder.update(
          [
            [RazorpayOrder.RAZORPAY_ORDER_ID, order.id],
            [RazorpayOrder.AMOUNT, finalAmount],
            [RazorpayOrder.CURRENCY, converted.currency],
            [RazorpayOrder.AMOUNT_INR, plugin.price],
            [RazorpayOrder.RECEIPT, receipt],
            [RazorpayOrder.RAZORPAY_PAYMENT_ID, null],
            [RazorpayOrder.STATUS, RazorpayOrder.STATUS_CREATED],
          ],
          [RazorpayOrder.ID, reuseOrderId],
        );
      } catch (err) {
        log.error('Plugin order not updated', { error: err, order: reuseOrderId, user: user.id, plugin: plugin.id });
        res.status(500).send({ error: 'Failed to update order' });
        return;
      }
    } else {
      try {
        await RazorpayOrder.insert(
          [RazorpayOrder.RAZORPAY_ORDER_ID, order.id],
          [RazorpayOrder.USER_ID, user.id],
          [RazorpayOrder.PLUGIN_ID, plugin.id],
          [RazorpayOrder.PRODUCT_TYPE, RazorpayOrder.PRODUCT_PLUGIN],
          [RazorpayOrder.AMOUNT, finalAmount],
          [RazorpayOrder.CURRENCY, converted.currency],
          [RazorpayOrder.AMOUNT_INR, plugin.price],
          [RazorpayOrder.RECEIPT, receipt],
        );
      } catch (err) {
        log.error('Plugin order not saved', { error: err, user: user.id, plugin: plugin.id });

        const [raceRec] = await RazorpayOrder.get(
          [RazorpayOrder.RAZORPAY_ORDER_ID, RazorpayOrder.STATUS, RazorpayOrder.AMOUNT, RazorpayOrder.CURRENCY],
          [
            [RazorpayOrder.USER_ID, user.id],
            [RazorpayOrder.PLUGIN_ID, plugin.id],
            [RazorpayOrder.PRODUCT_TYPE, RazorpayOrder.PRODUCT_PLUGIN],
            [RazorpayOrder.STATUS, [RazorpayOrder.STATUS_CREATED, RazorpayOrder.STATUS_PENDING], 'IN'],
          ],
        );

        if (raceRec) {
          res.send({
            orderId: raceRec.razorpay_order_id,
            amount: raceRec.amount,
            currency: raceRec.currency,
            keyId: process.env.PG_KEY_ID,
            pluginName: plugin.name,
            pluginId: plugin.id,
            userEmail: user.email,
            originalPrice: plugin.price,
            displayCurrency: raceRec.currency,
            existingOrder: true,
          });
          return;
        }
      }
    }

    res.send({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: process.env.PG_KEY_ID,
      pluginName: plugin.name,
      pluginId: plugin.id,
      userEmail: user.email,
      originalPrice: plugin.price,
      displayCurrency: converted.currency,
    });
  } catch (error) {
    log.error('Plugin order not created', { error });
    res.status(500).send({ error: 'Failed to create order' });
  }
});

/**
 * Verify Razorpay payment and create purchase record
 * POST /api/razorpay/verify
 * Body: { razorpay_order_id, razorpay_payment_id, razorpay_signature, pluginId }
 */
router.post('/verify', async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, pluginId } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !pluginId) {
      res.status(400).send({ error: 'Missing required fields' });
      return;
    }

    // Verify signature (timing-safe comparison)
    const generatedSignature = crypto
      .createHmac('sha256', process.env.PG_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (
      generatedSignature.length !== razorpay_signature.length ||
      !crypto.timingSafeEqual(Buffer.from(generatedSignature), Buffer.from(razorpay_signature))
    ) {
      res.status(400).send({ error: 'Invalid payment signature' });
      return;
    }

    // Fetch the Razorpay order to verify amount and pluginId from server-side notes
    const rzpOrder = await getRazorpay().orders.fetch(razorpay_order_id);
    if (rzpOrder?.status !== 'paid') {
      // Payment was attempted (valid signature) but not yet captured —
      // transition from 'created' to 'pending' so the user sees their order as processing.
      if (rzpOrder && rzpOrder.status === 'attempted') {
        await RazorpayOrder.update(
          [[RazorpayOrder.STATUS, RazorpayOrder.STATUS_PENDING]],
          [
            [RazorpayOrder.RAZORPAY_ORDER_ID, razorpay_order_id],
            [RazorpayOrder.STATUS, RazorpayOrder.STATUS_CREATED],
          ],
        ).catch((err) => log.error('Plugin order not marked as pending', { error: err, user: user.id, plugin: rzpOrder.notes?.pluginId }));
      }

      res.status(400).send({
        code: 'PAYMENT_PROCESSING',
        error: 'Payment is still processing. Your purchase will be activated automatically once payment is confirmed.',
      });
      return;
    }

    // Verify pluginId matches what was set in the order notes during create-order
    if (rzpOrder.notes?.pluginId !== pluginId) {
      res.status(400).send({ error: 'Plugin ID mismatch' });
      return;
    }

    const [plugin] = await Plugin.get([Plugin.ID, pluginId]);
    if (!plugin) {
      res.status(404).send({ error: 'Plugin not found' });
      return;
    }

    // Verify INR price from server-set notes (rzpOrder.amount may be in foreign currency).
    // Falls back to plugin.price for old orders that predate original_amount_inr in notes.
    const orderInrPrice = Number(rzpOrder.notes?.original_amount_inr ?? plugin.price);
    const orderTargetCurrency = rzpOrder.notes?.target_currency;
    if (orderInrPrice !== plugin.price) {
      res.status(400).send({ error: 'Payment amount does not match plugin price' });
      return;
    }
    if (orderTargetCurrency && !CURRENCIES[orderTargetCurrency]) {
      res.status(400).send({ error: 'Invalid currency in order' });
      return;
    }

    if (!(await recordPayment(razorpay_order_id, razorpay_payment_id))) {
      res.status(400).send({ error: 'This payment was refunded' });
      return;
    }
    await ensurePurchaseOwnership(razorpay_order_id, razorpay_payment_id);
    await markPaid(razorpay_order_id);

    res.send({ success: true, message: 'Payment verified and purchase recorded' });
  } catch (error) {
    log.error('Plugin payment not verified', { error });
    res.status(500).send({ error: 'Failed to verify payment' });
  }
});

/**
 * Check if user owns a plugin
 * GET /api/razorpay/check-ownership/:pluginId
 */
router.get('/check-ownership/:pluginId', async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.send({ owned: false });
      return;
    }

    const { pluginId } = req.params;
    const [order] = await Order.get([
      [Order.USER_ID, user.id],
      [Order.PLUGIN_ID, pluginId],
      [Order.STATE, Order.STATE_PURCHASED],
    ]);

    res.send({ owned: !!order });
  } catch (error) {
    log.error('Plugin ownership not checked', { error });
    res.status(500).send({ error: 'Failed to check ownership' });
  }
});

/**
 * Get user's purchased plugins with full details
 * GET /api/razorpay/my-purchases
 *
 * For web: Uses session cookie
 * For app: Pass ?token=auth_token query param
 *
 * Returns array of purchased plugins with full plugin info
 */
router.get('/my-purchases{/:pluginId}', async (req, res) => {
  try {
    const { pluginId } = req.params;
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const where = [
      [Order.USER_ID, user.id],
      [Order.STATE, Order.STATE_PURCHASED],
    ];

    if (pluginId) {
      where.push([Order.PLUGIN_ID, pluginId]);
    }

    // Get all purchased orders for user
    const orders = await Order.get([Order.ID, Order.PLUGIN_ID, Order.AMOUNT, Order.CURRENCY, Order.CREATED_AT, Order.PROVIDER], where);

    const purchasedPlugins = await Promise.all(
      orders.map(async (order) => {
        const [plugin] = await Plugin.get([Plugin.ID, order.plugin_id]);
        if (!plugin) return null;

        const provider = order.provider || 'google_play';
        const elapsed = Date.now() - parseDbTime(order.created_at).getTime();
        const refundEligible = provider === 'razorpay' && elapsed <= REFUND_WINDOW_MS;
        const currency = order.currency ? CURRENCIES[order.currency.toUpperCase()] : null;

        return {
          ...plugin,
          currency: order.currency,
          purchasedAt: order.created_at,
          purchaseAmount: formatAmount(order.amount, order.currency),
          purchaseAmountCurrency: order.currency,
          purchaseAmountCurrencySymbol: currency?.symbol,
          purchaseProvider: provider,
          purchaseOrderId: order.id,
          refundEligible,
        };
      }),
    );

    if (pluginId) {
      const [plugin] = purchasedPlugins;

      if (!plugin) {
        res.status(404).send({ error: 'Purchase not found' });
        return;
      }

      res.send(purchasedPlugins[0]);
      return;
    }

    // Filter out nulls (deleted plugins)
    res.send(purchasedPlugins.filter(Boolean));
  } catch (error) {
    log.error('Purchases not loaded', { error });
    res.status(500).send({ error: 'Failed to fetch purchases' });
  }
});

/**
 * List all Razorpay orders for the logged-in user
 * GET /api/razorpay/orders
 *
 * Optional query params:
 *   status      - Filter by order status (created, pending, paid, failed, refunded, cancelled)
 *   productType - Filter by product type (plugin, acode_pro)
 */
router.get('/orders', async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const { status, productType } = req.query;
    const where = [[RazorpayOrder.USER_ID, user.id]];
    if (status) {
      where.push([RazorpayOrder.STATUS, status]);
    } else {
      where.push([RazorpayOrder.STATUS, RazorpayOrder.STATUS_CREATED, '<>']);
    }
    if (productType) {
      where.push([RazorpayOrder.PRODUCT_TYPE, productType]);
    }

    const orders = await RazorpayOrder.for('internal').get(
      [
        RazorpayOrder.ID,
        RazorpayOrder.RAZORPAY_ORDER_ID,
        RazorpayOrder.RAZORPAY_PAYMENT_ID,
        RazorpayOrder.PRODUCT_TYPE,
        RazorpayOrder.PLUGIN_ID,
        RazorpayOrder.AMOUNT,
        RazorpayOrder.CURRENCY,
        RazorpayOrder.STATUS,
        RazorpayOrder.CREATED_AT,
      ],
      where,
      { orderBy: `${RazorpayOrder.CREATED_AT} DESC` },
    );

    const pluginIds = [...new Set(orders.map((o) => o.plugin_id).filter(Boolean))];
    const pluginMap = new Map();
    if (pluginIds.length) {
      const plugins = await Plugin.get([Plugin.ID, Plugin.NAME], [Plugin.ID, pluginIds, 'IN']);
      for (const p of plugins) {
        pluginMap.set(String(p.id), p.name);
      }
    }

    const sponsorOrderIds = orders.filter((o) => o.product_type === 'sponsor').map((o) => o.razorpay_order_id);
    const sponsorMap = new Map();
    if (sponsorOrderIds.length) {
      const sponsors = await Sponsor.get([Sponsor.TIER, Sponsor.ORDER_ID], [Sponsor.ORDER_ID, sponsorOrderIds, 'IN']);
      for (const s of sponsors) {
        sponsorMap.set(s.order_id, s.tier);
      }
    }

    const result = orders.map((order) => {
      const subunit = getSubunitDigits(order.currency) ?? 2;
      const baseUnits = order.amount / 10 ** subunit;
      const tier = order.product_type === 'sponsor' ? sponsorMap.get(order.razorpay_order_id) : null;

      return {
        id: order.id,
        razorpayOrderId: order.razorpay_order_id,
        razorpayPaymentId: order.razorpay_payment_id,
        productType: order.product_type,
        pluginId: order.plugin_id,
        pluginName: getProductDisplayName(order.product_type, order.plugin_id, pluginMap),
        sponsorTier: tier,
        status: order.status,
        amount: formatAmount(baseUnits, order.currency),
        currency: order.currency,
        currencySymbol: CURRENCIES[order.currency?.toUpperCase()]?.symbol || '',
        createdAt: order.created_at,
      };
    });

    const rzpOrderIds = new Set(orders.map((o) => o.razorpay_order_id).filter(Boolean));
    const rzpPaymentIds = new Set(orders.map((o) => o.razorpay_payment_id).filter(Boolean));

    const legacyOrders = await Order.for('internal').get(
      [Order.ID, Order.ORDER_ID, Order.TOKEN, Order.PLUGIN_ID, Order.AMOUNT, Order.CURRENCY, Order.STATE, Order.CREATED_AT],
      [
        [Order.USER_ID, user.id],
        [Order.PROVIDER, Order.PROVIDER_RAZORPAY],
      ],
    );

    const unmatchedLegacy = legacyOrders.filter((o) => !rzpOrderIds.has(o.order_id));

    const legacyPluginIds = [...new Set(unmatchedLegacy.map((o) => o.plugin_id).filter(Boolean))];
    if (legacyPluginIds.length) {
      const legacyPlugins = await Plugin.get([Plugin.ID, Plugin.NAME], [Plugin.ID, legacyPluginIds, 'IN']);
      for (const p of legacyPlugins) {
        if (!pluginMap.has(String(p.id))) {
          pluginMap.set(String(p.id), p.name);
        }
      }
    }

    const legacyResult = unmatchedLegacy.map((o) => ({
      id: `legacy_${o.id}`,
      razorpayOrderId: o.order_id,
      razorpayPaymentId: o.token,
      productType: 'plugin',
      pluginId: o.plugin_id,
      pluginName: pluginMap.get(String(o.plugin_id)) || 'Deleted Plugin',
      status: purchaseStateToStatus(o.state),
      amount: formatAmount(o.amount, o.currency),
      currency: o.currency,
      currencySymbol: CURRENCIES[o.currency?.toUpperCase()]?.symbol || '',
      createdAt: o.created_at,
    }));

    if (user.acode_pro === 1 || user.acode_pro === true) {
      const [fullUser] = await User.get([User.PRO_PURCHASE_TOKEN, User.PRO_PURCHASED_AT], [User.ID, user.id]);
      if (fullUser?.pro_purchase_token && !rzpPaymentIds.has(fullUser.pro_purchase_token)) {
        const proPrice = Number(await AppConfig.getValue('acode_pro_price'));
        const proCurrency = 'INR';
        legacyResult.push({
          id: 'legacy_pro',
          razorpayOrderId: null,
          razorpayPaymentId: fullUser.pro_purchase_token,
          productType: 'acode_pro',
          pluginId: null,
          pluginName: 'Acode Pro',
          status: 'paid',
          amount: formatAmount(proPrice, proCurrency),
          currency: proCurrency,
          currencySymbol: CURRENCIES[proCurrency]?.symbol || '',
          createdAt: fullUser.pro_purchased_at,
        });
      }
    }

    // Apply status/productType filters to legacy results so callers
    // like updateOrdersBadge(?status=created) or the plugin page
    // (?status=created&productType=plugin) aren't polluted with
    // unrelated legacy records.
    const filteredLegacy = legacyResult.filter((entry) => {
      if (status && entry.status !== status) return false;
      if (productType && entry.productType !== productType) return false;
      return true;
    });
    legacyResult.length = 0;
    legacyResult.push(...filteredLegacy);

    const combined = [...result, ...legacyResult].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    res.send(combined);
  } catch (error) {
    log.error('Orders not loaded', { error });
    res.status(500).send({ error: 'Failed to fetch orders' });
  }
});

/**
 * Get a single Razorpay order detail
 * GET /api/razorpay/orders/:orderId
 */
router.get('/orders/:orderId', async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const { orderId } = req.params;

    const [order] = await RazorpayOrder.get(
      ['*'],
      [
        [RazorpayOrder.RAZORPAY_ORDER_ID, orderId],
        [RazorpayOrder.USER_ID, user.id],
      ],
    );

    if (!order) {
      const [legacy] = await Order.get(
        ['*'],
        [
          [Order.ORDER_ID, orderId],
          [Order.USER_ID, user.id],
          [Order.PROVIDER, Order.PROVIDER_RAZORPAY],
        ],
      );

      if (legacy) {
        let pluginName = 'Deleted Plugin';
        if (legacy.plugin_id) {
          const [plugin] = await Plugin.get([Plugin.ID, Plugin.NAME], [Plugin.ID, legacy.plugin_id]);
          pluginName = plugin?.name || 'Deleted Plugin';
        }

        let refundEligible = false;
        if (Number(legacy.state) === Order.STATE_PURCHASED) {
          const elapsed = Date.now() - parseDbTime(legacy.created_at).getTime();
          refundEligible = elapsed <= REFUND_WINDOW_MS;
        }

        res.send({
          id: `legacy_${legacy.id}`,
          razorpayOrderId: legacy.order_id,
          razorpayPaymentId: legacy.token,
          productType: 'plugin',
          pluginId: legacy.plugin_id,
          pluginName,
          status: purchaseStateToStatus(legacy.state),
          amount: formatAmount(legacy.amount, legacy.currency),
          currency: legacy.currency,
          currencySymbol: CURRENCIES[legacy.currency?.toUpperCase()]?.symbol || '',
          amountInr: null,
          receipt: null,
          createdAt: legacy.created_at,
          updatedAt: legacy.updated_at || legacy.created_at,
          purchaseOrderId: legacy.id,
          refundEligible,
        });
        return;
      }

      res.status(404).send({ error: 'Order not found' });
      return;
    }

    let pluginName = getProductDisplayName(order.product_type, null, null);
    if (order.product_type === 'plugin' && order.plugin_id) {
      const [plugin] = await Plugin.get([Plugin.ID, Plugin.NAME], [Plugin.ID, order.plugin_id]);
      pluginName = plugin?.name || 'Deleted Plugin';
    }

    let sponsorTier = null;
    if (order.product_type === 'sponsor') {
      const [linked] = await Sponsor.get([Sponsor.TIER], [Sponsor.ORDER_ID, order.razorpay_order_id]);
      sponsorTier = linked?.tier || null;
    }

    const [purchaseOrder] = await Order.get([Order.ID, Order.STATE, Order.CREATED_AT, Order.PROVIDER], [Order.ORDER_ID, order.razorpay_order_id]);

    let refundEligible = false;
    if (purchaseOrder && Number(purchaseOrder.state) === Order.STATE_PURCHASED && purchaseOrder.provider === 'razorpay') {
      const elapsed = Date.now() - parseDbTime(purchaseOrder.created_at).getTime();
      refundEligible = elapsed <= REFUND_WINDOW_MS;
    }

    const subunit = getSubunitDigits(order.currency) ?? 2;
    const baseUnits = order.amount / 10 ** subunit;

    res.send({
      id: order.id,
      razorpayOrderId: order.razorpay_order_id,
      razorpayPaymentId: order.razorpay_payment_id,
      productType: order.product_type,
      pluginId: order.plugin_id,
      pluginName,
      sponsorTier,
      status: order.status,
      amount: formatAmount(baseUnits, order.currency),
      currency: order.currency,
      currencySymbol: CURRENCIES[order.currency?.toUpperCase()]?.symbol || '',
      amountInr: order.amount_inr,
      receipt: order.receipt,
      createdAt: order.created_at,
      updatedAt: order.updated_at,
      purchaseOrderId: purchaseOrder?.id || null,
      refundEligible,
    });
  } catch (error) {
    log.error('Order not loaded', { error });
    res.status(500).send({ error: 'Failed to fetch order' });
  }
});

/**
 * Razorpay Webhook Handler
 * POST /api/razorpay/webhook
 *
 * Handles events:
 * - payment.captured: Payment successfully captured
 * - payment.failed: Payment failed
 * - order.paid: Order fully paid
 * - refund.created, refund.processed: Refund issued or processed (e.g., from Razorpay Dashboard)
 *
 * Configure this webhook URL in Razorpay Dashboard:
 * Settings → Webhooks → Add New Webhook
 * URL: https://yourdomain.com/api/razorpay/webhook
 * Events: payment.captured, payment.failed, order.paid, refund.created, refund.processed
 */
router.post('/webhook', async (req, res) => {
  try {
    const webhookSecret = process.env.PG_WEBHOOK_SECRET;
    const isProduction = process.env.NODE_ENV === 'production';

    // Require webhook secret in production
    if (isProduction && !webhookSecret) {
      log.error('Razorpay webhook secret is missing');
      res.status(500).send({ error: 'Webhook not configured' });
      return;
    }

    // req.body is a raw Buffer when using express.raw() middleware
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body));

    // Verify webhook signature using raw body
    if (webhookSecret) {
      const signature = req.headers['x-razorpay-signature'];
      const expectedSignature = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');

      if (
        !signature ||
        signature.length !== expectedSignature.length ||
        !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature))
      ) {
        log.warn('Razorpay webhook with a wrong signature refused');
        res.status(400).send({ error: 'Invalid signature' });
        return;
      }
    }

    // Parse the raw body to get event data
    const { event, payload } = JSON.parse(rawBody.toString());
    log.debug('Razorpay webhook received', { event });

    switch (event) {
      case 'payment.captured': {
        const payment = payload.payment.entity;
        const orderId = payment.order_id;
        const paymentId = payment.id;

        const [rzpRecord] = await RazorpayOrder.get([RazorpayOrder.ID, RazorpayOrder.STATUS], [RazorpayOrder.RAZORPAY_ORDER_ID, orderId]);
        if (rzpRecord) {
          // Razorpay can deliver it again after a refund.
          if ([RazorpayOrder.STATUS_CANCELLED, RazorpayOrder.STATUS_REFUNDING, RazorpayOrder.STATUS_REFUNDED].includes(rzpRecord.status)) {
            // Paid after it was cancelled, so the buyer may have got nothing, and nothing looks at it again.
            const level = rzpRecord.status === RazorpayOrder.STATUS_CANCELLED ? 'error' : 'debug';
            log[level]('Payment of a closed order ignored', { event, order: rzpRecord.id, status: rzpRecord.status });
            break;
          }
          if (!(await recordPayment(orderId, paymentId))) break;
        }

        await ensurePurchaseOwnership(orderId, paymentId);
        await markPaid(orderId);
        break;
      }

      case 'payment.failed': {
        const payment = payload.payment.entity;
        const orderId = payment.order_id;

        // An order can have both failed and captured attempts, delivered out of order.
        // A failed attempt must never revoke an already purchased plugin.
        const [record] = await RazorpayOrder.get(
          [RazorpayOrder.ID, RazorpayOrder.STATUS, RazorpayOrder.RAZORPAY_PAYMENT_ID],
          [RazorpayOrder.RAZORPAY_ORDER_ID, orderId],
        );
        const failureStates = [RazorpayOrder.STATUS_CREATED, RazorpayOrder.STATUS_PENDING];
        if (!record || !failureStates.includes(record.status)) break;

        try {
          const payments = await getRazorpay().orders.fetchPayments(orderId);
          if (!Array.isArray(payments.items) || !payments.items.length || Number(payments.count ?? payments.items.length) !== payments.items.length) {
            throw new Error('Incomplete Razorpay payment attempts response.');
          }
          if (payments.items?.some((attempt) => ['created', 'authorized', 'captured', 'refunded'].includes(attempt.status))) break;
        } catch (error) {
          log.error('Failed payment not checked with Razorpay', { error, order: record.id });
          // Invalid/missing provider orders need investigation, not endless webhook retries.
          const status = Number(error.statusCode ?? error.response?.status);
          if (status === 400 || status === 404) break;
          res.status(503).send({ error: 'Payment verification unavailable; retry webhook.' });
          return;
        }

        // RETURNING distinguishes a new failure from duplicates and capture races.
        const [failedRzpOrder] = await Entity.execSql(
          `UPDATE razorpay_order SET status = ?
           WHERE razorpay_order_id = ? AND status = ? AND razorpay_payment_id IS ?
           RETURNING user_id, plugin_id, product_type`,
          [RazorpayOrder.STATUS_FAILED, orderId, record.status, record.razorpay_payment_id ?? null],
          RazorpayOrder,
        );
        if (!failedRzpOrder) break;

        const isSponsor = failedRzpOrder.product_type === RazorpayOrder.PRODUCT_SPONSOR;
        const [failedUser] = await User.get([User.EMAIL, User.NAME, User.ROLE], [User.ID, failedRzpOrder.user_id]);
        // Not to guests: nothing was paid, so the address in the form can be anyone's. They see the failure on the page.
        if (failedUser && failedUser.role !== User.ROLE_DELETED) {
          let itemName = 'your purchase';
          if (failedRzpOrder.product_type === 'acode_pro') {
            itemName = 'Acode Pro';
          } else if (isSponsor) {
            itemName = 'your sponsorship';
          } else if (failedRzpOrder.plugin_id) {
            const [failedPlugin] = await Plugin.get([Plugin.ID, Plugin.NAME], [Plugin.ID, failedRzpOrder.plugin_id]);
            itemName = failedPlugin?.name || 'your plugin';
          }
          const [latest] = await RazorpayOrder.get([RazorpayOrder.STATUS], [RazorpayOrder.RAZORPAY_ORDER_ID, orderId]);
          if (latest?.status !== RazorpayOrder.STATUS_FAILED) break;
          sendEmail(
            failedUser.email,
            failedUser.name,
            'Your payment was not completed',
            `Your payment for <strong>${escapeHtml(itemName)}</strong> could not be completed. No charges were made. You can try again anytime from the ${isSponsor ? '<a href="https://acode.app/become-sponsor">sponsorship page</a>' : '<a href="https://acode.app/orders">Orders page</a>'}.<br><br>If you need help, reach out at <a href="https://acode.app/contact">acode.app/contact</a>.`,
          ).catch((err) => log.error('Payment failure email not sent', { error: err, user: failedRzpOrder.user_id }));
        }
        break;
      }

      case 'order.paid': {
        const order = payload.order.entity;
        const orderId = order.id;

        const [rzpRecord] = await RazorpayOrder.get(
          [RazorpayOrder.ID, RazorpayOrder.STATUS, RazorpayOrder.PRODUCT_TYPE],
          [RazorpayOrder.RAZORPAY_ORDER_ID, orderId],
        );
        if (rzpRecord) {
          // Razorpay can deliver it again after a refund.
          if ([RazorpayOrder.STATUS_CANCELLED, RazorpayOrder.STATUS_REFUNDING, RazorpayOrder.STATUS_REFUNDED].includes(rzpRecord.status)) {
            // Paid after it was cancelled, so the buyer may have got nothing, and nothing looks at it again.
            const level = rzpRecord.status === RazorpayOrder.STATUS_CANCELLED ? 'error' : 'debug';
            log[level]('Payment of a closed order ignored', { event, order: rzpRecord.id, status: rzpRecord.status });
            break;
          }
          if (rzpRecord.status === RazorpayOrder.STATUS_PAID) break;
          // Open while the payment is looked up, also if an earlier attempt failed.
          if (!(await recordPayment(orderId, null))) break;
        }

        const payments = await getRazorpay().orders.fetchPayments(orderId);
        const paymentId = payments.items?.find((payment) => payment.status === 'captured')?.id ?? null;
        // Without its payment, a purchase couldn't be refunded. Only a sponsorship can get it later. The order stays open
        // for payment.captured or the order check.
        if (!paymentId && rzpRecord?.product_type !== RazorpayOrder.PRODUCT_SPONSOR) break;
        if (!(await recordPayment(orderId, paymentId))) break;
        await ensurePurchaseOwnership(orderId, paymentId);
        if (paymentId) await markPaid(orderId);
        break;
      }

      case 'payment.authorized':
      case 'payment.pending': {
        const payment = payload.payment.entity;
        const orderId = payment.order_id;
        const paymentId = payment.id;

        // Transition from 'created' to 'pending' — payment was attempted, bank is processing.
        await RazorpayOrder.update(
          [
            [RazorpayOrder.STATUS, RazorpayOrder.STATUS_PENDING],
            [RazorpayOrder.RAZORPAY_PAYMENT_ID, paymentId],
          ],
          [
            [RazorpayOrder.RAZORPAY_ORDER_ID, orderId],
            [RazorpayOrder.STATUS, RazorpayOrder.STATUS_CREATED],
          ],
        ).catch((err) => log.error('Order not marked as pending', { error: err, event }));
        break;
      }

      case 'refund.created': {
        const paymentId = payload.refund.entity.payment_id;
        if (paymentId) {
          const [order] = await RazorpayOrder.get([RazorpayOrder.STATUS], [RazorpayOrder.RAZORPAY_PAYMENT_ID, paymentId]);
          if (order && order.status !== RazorpayOrder.STATUS_REFUNDED && order.status !== RazorpayOrder.STATUS_REFUNDING) {
            markRefunding(paymentId).catch((err) => log.error('Order not marked as refunding', { error: err }));
          }
        }
        break;
      }

      case 'refund.processed': {
        const paymentId = payload.refund.entity.payment_id;
        if (!paymentId) {
          log.warn('Refund without a payment ignored', { event });
          break;
        }

        // Not 'refunded' until the purchase is cancelled, so that the order check repeats it if that fails.
        await markRefunding(paymentId);

        const [refundOrder] = await RazorpayOrder.get([RazorpayOrder.PRODUCT_TYPE], [RazorpayOrder.RAZORPAY_PAYMENT_ID, paymentId]);

        await cancelPurchase(refundOrder?.product_type, paymentId);

        // RETURNING lets only one of several deliveries send the email.
        const [refunded] = await Entity.execSql(
          'UPDATE razorpay_order SET status = ? WHERE razorpay_payment_id = ? AND status = ? RETURNING id',
          [RazorpayOrder.STATUS_REFUNDED, paymentId, RazorpayOrder.STATUS_REFUNDING],
          RazorpayOrder,
        );
        if (refunded) {
          log.info('Refund processed', { product: refundOrder?.product_type });
          notifyRefund(paymentId).catch((err) => log.error('Refund email not sent', { error: err, product: refundOrder?.product_type }));
        }

        break;
      }

      default:
        log.debug('Razorpay event not handled', { event });
    }

    // Always respond 200 to acknowledge receipt
    res.status(200).send({ status: 'ok' });
  } catch (error) {
    log.error('Razorpay webhook not processed', { error });
    // Still respond 200 to prevent Razorpay from retrying
    res.status(200).send({ status: 'error', message: error.message });
  }
});

/**
 * Fetch payment status from Razorpay API
 * GET /api/razorpay/payment-status/:paymentId
 */
router.get('/payment-status/:paymentId', async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const { paymentId } = req.params;

    // Verify the payment belongs to this user before exposing details
    const [order] = await Order.get([Order.TOKEN, paymentId]);
    if (!order) {
      res.status(404).send({ error: 'Payment not found' });
      return;
    }
    if (order.user_id !== user.id && !user.isAdmin) {
      res.status(403).send({ error: 'Forbidden' });
      return;
    }

    const payment = await getRazorpay().payments.fetch(paymentId);

    res.send({
      status: payment.status,
      captured: payment.status === 'captured',
      amount: payment.amount / 10 ** (getSubunitDigits(payment.currency) ?? 2),
      orderId: payment.order_id,
    });
  } catch (error) {
    log.error('Payment status not loaded', { error });
    res.status(500).send({ error: 'Failed to fetch payment status' });
  }
});

/**
 * Get Acode Pro status and price
 * GET /api/razorpay/pro-status
 */
router.get('/pro-status', async (req, res) => {
  try {
    const price = Number(await AppConfig.getValue('acode_pro_price'));
    const user = await getLoggedInUser(req);

    if (!price || price <= 0) {
      res.status(503).send({ error: 'Acode Pro is not available for purchase right now. Please try again later.' });
      return;
    }

    const currency = detectUserCurrency(req);
    const converted = await convertPrice(price, currency.code);

    if (!user) {
      res.send({
        isPro: false,
        price: formatAmount(converted.amount, converted.currency),
        currency: converted.currency,
        symbol: converted.symbol,
        refundEligible: false,
      });
      return;
    }

    const isPro = user.acode_pro === 1 || user.acode_pro === true;
    let refundEligible = false;

    if (isPro && user.pro_purchased_at) {
      const elapsed = Date.now() - parseDbTime(user.pro_purchased_at).getTime();
      refundEligible = elapsed <= REFUND_WINDOW_MS;
    }

    res.send({
      isPro,
      refundEligible,
      currency: converted.currency,
      symbol: converted.symbol,
      price: formatAmount(converted.amount, converted.currency),
      purchasedAt: user.pro_purchased_at || null,
    });
  } catch (error) {
    log.error('Acode Pro status not loaded', { error });
    res.status(500).send({ error: 'Failed to fetch pro status' });
  }
});

/**
 * Get sponsor tier prices converted to user's currency
 * GET /api/razorpay/sponsor-prices
 */
router.get('/sponsor-prices', async (req, res) => {
  try {
    const currency = detectUserCurrency(req);
    const result = { currency: currency.code, symbol: currency.symbol, tiers: {} };
    const tiers = Sponsor.SPONSOR_TIERS;

    for (const [key, tier] of Object.entries(tiers)) {
      const converted = await convertPrice(tier.price, currency.code);
      result.tiers[key] = {
        label: tier.label,
        price: formatAmount(converted.amount, converted.currency),
        description: tier.description,
        key,
      };
    }

    res.send(result);
  } catch (error) {
    log.error('Sponsor prices not loaded', { error });
    res.status(500).send({ error: 'Failed to fetch sponsor prices' });
  }
});

/**
 * Create a Razorpay order for Acode Pro purchase
 * POST /api/razorpay/create-pro-order
 */
router.post('/create-pro-order', async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Please log in to purchase Acode Pro' });
      return;
    }

    if (user.acode_pro === 1 || user.acode_pro === true) {
      res.status(400).send({ error: 'You already have Acode Pro' });
      return;
    }

    const [existingProOrder] = await RazorpayOrder.get(
      [RazorpayOrder.ID, RazorpayOrder.RAZORPAY_ORDER_ID, RazorpayOrder.STATUS, RazorpayOrder.AMOUNT, RazorpayOrder.CURRENCY],
      [
        [RazorpayOrder.USER_ID, user.id],
        [RazorpayOrder.PRODUCT_TYPE, RazorpayOrder.PRODUCT_PRO],
        [
          RazorpayOrder.STATUS,
          [
            RazorpayOrder.STATUS_CREATED,
            RazorpayOrder.STATUS_PENDING,
            RazorpayOrder.STATUS_PAID,
            RazorpayOrder.STATUS_FAILED,
            RazorpayOrder.STATUS_CANCELLED,
            RazorpayOrder.STATUS_REFUNDED,
            RazorpayOrder.STATUS_REFUNDING,
          ],
          'IN',
        ],
      ],
    );

    let reuseOrderId = null;

    const currency = detectUserCurrency(req);

    if (existingProOrder) {
      if (existingProOrder.status === RazorpayOrder.STATUS_PENDING) {
        res.status(409).send({ error: 'A payment is already being processed for Acode Pro. Please wait for it to complete.' });
        return;
      }

      if (existingProOrder.status === RazorpayOrder.STATUS_PAID) {
        await ensurePurchaseOwnership(existingProOrder.razorpay_order_id, null);
        res.status(400).send({ error: 'You already have Acode Pro' });
        return;
      }

      // REFUNDED/REFUNDING → create a fresh record (no reuse)
      if (existingProOrder.status !== RazorpayOrder.STATUS_REFUNDED && existingProOrder.status !== RazorpayOrder.STATUS_REFUNDING) {
        if (existingProOrder.status !== RazorpayOrder.STATUS_CANCELLED && existingProOrder.status !== RazorpayOrder.STATUS_FAILED) {
          await RazorpayOrder.update([[RazorpayOrder.STATUS, RazorpayOrder.STATUS_CANCELLED]], [RazorpayOrder.ID, existingProOrder.id]);
        }

        reuseOrderId = existingProOrder.id;
      }
    }

    const price = Number(await AppConfig.getValue('acode_pro_price'));
    if (!price || price <= 0) {
      res.status(503).send({ error: 'Acode Pro is not available for purchase right now. Please try again later.' });
      return;
    }

    const converted = await convertPrice(price, currency.code);
    const subunitMultiplier = 10 ** getSubunitDigits(converted.currency);
    const receipt = `pro_${user.id}`.slice(0, 40);
    const order = await getRazorpay().orders.create({
      amount: Math.round(converted.amount * subunitMultiplier),
      currency: converted.currency,
      receipt,
      notes: {
        type: 'acode_pro',
        userId: user.id,
        userEmail: user.email,
        original_amount_inr: price,
        original_currency: 'INR',
        target_currency: converted.currency,
        exchange_rate: converted.rate,
      },
    });

    if (reuseOrderId) {
      try {
        await RazorpayOrder.update(
          [
            [RazorpayOrder.RAZORPAY_ORDER_ID, order.id],
            [RazorpayOrder.AMOUNT, Math.round(converted.amount * subunitMultiplier)],
            [RazorpayOrder.CURRENCY, converted.currency],
            [RazorpayOrder.AMOUNT_INR, price],
            [RazorpayOrder.RECEIPT, receipt],
            [RazorpayOrder.RAZORPAY_PAYMENT_ID, null],
            [RazorpayOrder.STATUS, RazorpayOrder.STATUS_CREATED],
          ],
          [RazorpayOrder.ID, reuseOrderId],
        );
      } catch (err) {
        log.error('Acode Pro order not updated', { error: err, order: reuseOrderId, user: user.id });
        res.status(500).send({ error: 'Failed to update order' });
        return;
      }
    } else {
      try {
        await RazorpayOrder.insert(
          [RazorpayOrder.RAZORPAY_ORDER_ID, order.id],
          [RazorpayOrder.USER_ID, user.id],
          [RazorpayOrder.PLUGIN_ID, null],
          [RazorpayOrder.PRODUCT_TYPE, RazorpayOrder.PRODUCT_PRO],
          [RazorpayOrder.AMOUNT, Math.round(converted.amount * subunitMultiplier)],
          [RazorpayOrder.CURRENCY, converted.currency],
          [RazorpayOrder.AMOUNT_INR, price],
          [RazorpayOrder.RECEIPT, receipt],
        );
      } catch (err) {
        log.error('Acode Pro order not saved', { error: err, user: user.id });

        const [raceRec] = await RazorpayOrder.get(
          [RazorpayOrder.RAZORPAY_ORDER_ID, RazorpayOrder.STATUS, RazorpayOrder.AMOUNT, RazorpayOrder.CURRENCY],
          [
            [RazorpayOrder.USER_ID, user.id],
            [RazorpayOrder.PRODUCT_TYPE, RazorpayOrder.PRODUCT_PRO],
            [RazorpayOrder.STATUS, [RazorpayOrder.STATUS_CREATED, RazorpayOrder.STATUS_PENDING], 'IN'],
          ],
        );

        if (raceRec) {
          res.send({
            orderId: raceRec.razorpay_order_id,
            amount: raceRec.amount,
            currency: raceRec.currency,
            keyId: process.env.PG_KEY_ID,
            userEmail: user.email,
            originalPrice: Number(await AppConfig.getValue('acode_pro_price')),
            displayCurrency: raceRec.currency,
            existingOrder: true,
          });
          return;
        }
      }
    }

    res.send({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: process.env.PG_KEY_ID,
      userEmail: user.email,
      originalPrice: price,
      displayCurrency: converted.currency,
    });
  } catch (error) {
    log.error('Acode Pro order not created', { error });
    res.status(500).send({ error: 'Failed to create order' });
  }
});

/**
 * Verify Razorpay payment for Acode Pro and activate
 * POST /api/razorpay/verify-pro
 * Body: { razorpay_order_id, razorpay_payment_id, razorpay_signature }
 */
router.post('/verify-pro', async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    // Reject if user is already Pro (prevents token overwrite and refund window reset)
    if (user.acode_pro === 1 || user.acode_pro === true) {
      res.send({ success: true, message: 'Acode Pro already activated' });
      return;
    }

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      res.status(400).send({ error: 'Missing required fields' });
      return;
    }

    // Verify signature (timing-safe comparison)
    const generatedSignature = crypto
      .createHmac('sha256', process.env.PG_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (
      generatedSignature.length !== razorpay_signature.length ||
      !crypto.timingSafeEqual(Buffer.from(generatedSignature), Buffer.from(razorpay_signature))
    ) {
      res.status(400).send({ error: 'Invalid payment signature' });
      return;
    }

    // Fetch the Razorpay order to verify it's paid and amount matches expected pro price
    const rzpOrder = await getRazorpay().orders.fetch(razorpay_order_id);
    if (rzpOrder?.status !== 'paid') {
      // Payment was attempted (valid signature) but not yet captured —
      // transition from 'created' to 'pending' so the user sees their order as processing.
      if (rzpOrder && rzpOrder.status === 'attempted') {
        await RazorpayOrder.update(
          [[RazorpayOrder.STATUS, RazorpayOrder.STATUS_PENDING]],
          [
            [RazorpayOrder.RAZORPAY_ORDER_ID, razorpay_order_id],
            [RazorpayOrder.STATUS, RazorpayOrder.STATUS_CREATED],
          ],
        ).catch((err) => log.error('Acode Pro order not marked as pending', { error: err, user: user.id }));
      }

      res.status(400).send({
        code: 'PAYMENT_PROCESSING',
        error: 'Payment is still processing. Your purchase will be activated automatically once payment is confirmed.',
      });
      return;
    }

    if (rzpOrder.notes?.type !== 'acode_pro') {
      res.status(400).send({ error: 'Order type mismatch' });
      return;
    }

    // Verify the order was created for this user (prevents cross-user payment reuse)
    if (String(rzpOrder.notes?.userId) !== String(user.id)) {
      res.status(403).send({ error: 'Order does not belong to this user' });
      return;
    }

    // Verify INR price from server-set notes (rzpOrder.amount may be in foreign currency).
    // The price may have changed between order creation and payment verification,
    // so we warn rather than reject on mismatch — the server set the correct amount at creation.
    const expectedPrice = Number(await AppConfig.getValue('acode_pro_price'));
    const orderInrPrice = Number(rzpOrder.notes?.original_amount_inr);
    if (orderInrPrice && orderInrPrice !== expectedPrice) {
      log.warn('Acode Pro bought at an earlier price', { paid: orderInrPrice, price: expectedPrice, user: user.id });
    }
    const orderTargetCurrency = rzpOrder.notes?.target_currency;
    if (orderTargetCurrency && !CURRENCIES[orderTargetCurrency]) {
      res.status(400).send({ error: 'Invalid currency in order' });
      return;
    }

    if (!(await recordPayment(razorpay_order_id, razorpay_payment_id))) {
      res.status(400).send({ error: 'This payment was refunded' });
      return;
    }
    await ensurePurchaseOwnership(razorpay_order_id, razorpay_payment_id);
    await markPaid(razorpay_order_id);

    res.send({ success: true, message: 'Acode Pro activated' });
  } catch (error) {
    log.error('Acode Pro payment not verified', { error });
    res.status(500).send({ error: 'Failed to verify payment' });
  }
});

/**
 * @param {object} body The sponsorship form
 * @returns {{ error: string } | { tier: string, name: string, email: string, website: string, tagline: string, image?: string }}
 */
function readSponsorForm(body) {
  // On one line, because the name is also in the header of emails.
  const text = (field) => (typeof body?.[field] === 'string' ? body[field].trim().replace(/\s+/g, ' ') : '');
  const form = { tier: text('tier'), name: text('name'), email: text('email'), website: '', tagline: text('tagline'), image: body?.image };
  if (!form.tier || !form.name || !form.email) return { error: 'Tier, name, and email are required' };
  if (!Object.hasOwn(Sponsor.SPONSOR_TIERS, form.tier)) return { error: 'Invalid tier' };
  if (form.name.length > 200) return { error: 'The name is too long' };
  if (form.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) return { error: 'Please enter a valid email address' };
  if (form.tagline.length > 500) return { error: 'The tagline is too long' };
  const website = text('website');
  if (website) {
    form.website = website.length <= 2048 ? safeSponsorWebsite(website) : '';
    if (!form.website || !new URL(form.website).hostname.includes('.')) return { error: 'Please enter a valid website, such as https://example.com' };
  }
  return form;
}

/**
 * Create a Razorpay order for Sponsor purchase. Works without an account. Every attempt is a new order and an earlier
 * one stays as it is, because it can still be paid, such as in another tab or with a late UPI approval.
 * POST /api/razorpay/create-sponsor-order
 */
router.post('/create-sponsor-order', sponsorOrderLimiter, async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    const userId = user?.id ?? (await User.getGuestId());
    const form = readSponsorForm(req.body);
    if (form.error) {
      res.status(400).send({ error: form.error });
      return;
    }

    const { tier, name, email, website, tagline, image } = form;
    const { price } = Sponsor.SPONSOR_TIERS[tier];

    if (user) {
      const [pending] = await RazorpayOrder.get(
        [RazorpayOrder.ID],
        [
          [RazorpayOrder.USER_ID, user.id],
          [RazorpayOrder.PRODUCT_TYPE, RazorpayOrder.PRODUCT_SPONSOR],
          [RazorpayOrder.STATUS, RazorpayOrder.STATUS_PENDING],
        ],
      );
      if (pending) {
        res.status(409).send({ error: 'A payment is already being processed for your sponsorship. Please wait for it to complete.' });
        return;
      }

      const active = await Sponsor.get(
        [Sponsor.EXPIRES_AT],
        [
          [Sponsor.USER_ID, user.id],
          [Sponsor.PACKAGE_NAME, 'web'],
          [Sponsor.STATUS, Sponsor.STATE_PURCHASED],
        ],
      );
      const until = active.map(({ expires_at: expiresAt }) => new Date(expiresAt ?? 0)).find((date) => date > new Date());
      if (until) {
        const day = until.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
        res.status(400).send({ error: `You already sponsor Acode until ${day}. Thank you! You can sponsor again after that.` });
        return;
      }
    }

    const currency = detectUserCurrency(req);
    let imageFilename = null;
    let imageData = null;
    if (image) {
      // Checked before payment, so an unusable image can simply be rejected.
      const decoded = await decodeSponsorImage(image);
      if (!decoded) {
        res.status(400).send({ error: 'This image can’t be used. Please choose a PNG, JPEG or WebP image of up to 5 MB.' });
        return;
      }
      imageFilename = `s_${crypto.randomUUID()}.${decoded.extension}`;
      imageData = decoded.buffer;
    }

    const converted = await convertPrice(price, currency.code);
    const subunitMultiplier = 10 ** getSubunitDigits(converted.currency);
    const receipt = `sponsor_${userId}_${Date.now()}`.slice(0, 40);
    const order = await getRazorpay().orders.create({
      amount: Math.round(converted.amount * subunitMultiplier),
      currency: converted.currency,
      receipt,
      notes: {
        type: 'sponsor',
        userId,
        userEmail: user?.email || email,
        tier,
        sponsorName: name,
        original_amount_inr: price,
        original_currency: 'INR',
        target_currency: converted.currency,
        exchange_rate: converted.rate,
      },
    });

    function writeImageFile(filename, data) {
      const sponsorsDir = path.resolve(__dirname, '../../data/sponsors');
      if (!fs.existsSync(sponsorsDir)) {
        fs.mkdirSync(sponsorsDir, { recursive: true });
      }
      fs.writeFileSync(path.join(sponsorsDir, filename), data);
    }

    function removeImageFile(filename) {
      if (!filename) return;
      try {
        const filePath = path.resolve(__dirname, '../../data/sponsors', filename);
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (_) {
        // ignore cleanup errors
      }
    }

    try {
      if (imageData) writeImageFile(imageFilename, imageData);
      await Sponsor.insert(
        [Sponsor.NAME, name],
        [Sponsor.EMAIL, email],
        [Sponsor.WEBSITE, website],
        [Sponsor.TAGLINE, tagline],
        [Sponsor.TIER, tier],
        [Sponsor.IMAGE, imageFilename || ''],
        [Sponsor.ORDER_ID, order.id],
        [Sponsor.TOKEN, order.id],
        [Sponsor.STATUS, Sponsor.STATE_PENDING],
        [Sponsor.PUBLIC, 1],
        [Sponsor.AMOUNT, price],
        [Sponsor.USER_ID, userId],
        [Sponsor.PACKAGE_NAME, 'web'],
      );
      await RazorpayOrder.insert(
        [RazorpayOrder.RAZORPAY_ORDER_ID, order.id],
        [RazorpayOrder.USER_ID, userId],
        [RazorpayOrder.PLUGIN_ID, null],
        [RazorpayOrder.PRODUCT_TYPE, RazorpayOrder.PRODUCT_SPONSOR],
        [RazorpayOrder.AMOUNT, Math.round(converted.amount * subunitMultiplier)],
        [RazorpayOrder.CURRENCY, converted.currency],
        [RazorpayOrder.AMOUNT_INR, price],
        [RazorpayOrder.RECEIPT, receipt],
      );
    } catch (error) {
      // Without both there would be nothing to activate after the payment.
      log.error('Sponsor order not saved', { error, user: userId });
      removeImageFile(imageFilename);
      await Sponsor.delete([Sponsor.ORDER_ID, order.id]).catch(() => {});
      res.status(500).send({ error: 'Failed to create order' });
      return;
    }

    res.send({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: process.env.PG_KEY_ID,
      userEmail: user?.email || email,
      tier,
      originalPrice: price,
      displayCurrency: converted.currency,
    });
  } catch (error) {
    log.error('Sponsor order not created', { error });
    res.status(500).send({ error: 'Failed to create order' });
  }
});

/**
 * Verify Razorpay payment for Sponsor and activate
 * POST /api/razorpay/verify-sponsor
 * Body: { razorpay_order_id, razorpay_payment_id, razorpay_signature }
 */
router.post('/verify-sponsor', sponsorVerifyLimiter, async (req, res) => {
  try {
    // Works without an account: only Razorpay can sign a payment, and it gives the signature to who paid.
    const user = await getWebLoggedInUser(req);
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};

    if (![razorpay_order_id, razorpay_payment_id, razorpay_signature].every((value) => value && typeof value === 'string')) {
      res.status(400).send({ error: 'Missing required fields' });
      return;
    }

    const generatedSignature = crypto
      .createHmac('sha256', process.env.PG_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (
      generatedSignature.length !== razorpay_signature.length ||
      !crypto.timingSafeEqual(Buffer.from(generatedSignature), Buffer.from(razorpay_signature))
    ) {
      res.status(400).send({ error: 'Invalid payment signature' });
      return;
    }

    const rzpOrder = await getRazorpay().orders.fetch(razorpay_order_id);
    if (rzpOrder?.status !== 'paid') {
      if (rzpOrder && rzpOrder.status === 'attempted') {
        await RazorpayOrder.update(
          [[RazorpayOrder.STATUS, RazorpayOrder.STATUS_PENDING]],
          [
            [RazorpayOrder.RAZORPAY_ORDER_ID, razorpay_order_id],
            [RazorpayOrder.STATUS, RazorpayOrder.STATUS_CREATED],
          ],
        ).catch((err) => log.error('Sponsor order not marked as pending', { error: err, user: user?.id }));
      }

      res.status(400).send({
        code: 'PAYMENT_PROCESSING',
        error: 'Payment is still processing. Your sponsorship will be activated automatically once payment is confirmed.',
      });
      return;
    }

    if (rzpOrder.notes?.type !== 'sponsor') {
      res.status(400).send({ error: 'Order type mismatch' });
      return;
    }

    // Someone may sign in after ordering as a guest.
    if (user && ![user.id, await User.getGuestId()].map(String).includes(String(rzpOrder.notes?.userId))) {
      res.status(403).send({ error: 'Order does not belong to this user' });
      return;
    }

    const [sponsor] = await Sponsor.get([Sponsor.STATUS], [Sponsor.ORDER_ID, razorpay_order_id]);
    if (!sponsor || sponsor.status === Sponsor.STATE_CANCELED) {
      res.status(400).send({ error: 'Sponsor order not found or already processed' });
      return;
    }

    if (!(await recordPayment(razorpay_order_id, razorpay_payment_id))) {
      res.status(400).send({ error: 'This payment was refunded' });
      return;
    }
    await activateSponsor(razorpay_order_id, razorpay_payment_id);
    await markPaid(razorpay_order_id);

    res.send({ success: true, message: 'Thank you for sponsoring Acode!' });
  } catch (error) {
    log.error('Sponsor payment not verified', { error });
    res.status(500).send({ error: 'Failed to verify payment' });
  }
});

/**
 * Refund Acode Pro purchase (within 2 hours of purchase)
 * POST /api/razorpay/refund-pro
 */
router.post('/refund-pro', async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    if (user.acode_pro !== 1 && user.acode_pro !== true) {
      res.status(400).send({ error: 'You do not have Acode Pro' });
      return;
    }

    // Fetch the purchase token (not included in safeColumns)
    const [fullUser] = await User.get([User.PRO_PURCHASE_TOKEN, User.PRO_PURCHASED_AT], [User.ID, user.id]);
    const purchaseToken = fullUser?.pro_purchase_token;
    const purchasedAt = fullUser?.pro_purchased_at;

    if (!purchaseToken) {
      res.status(400).send({ error: 'No purchase token found. Please contact support.' });
      return;
    }

    if (!purchasedAt) {
      res.status(400).send({ error: 'Purchase date not found. Please contact support.' });
      return;
    }

    const elapsed = Date.now() - parseDbTime(purchasedAt).getTime();
    if (elapsed > REFUND_WINDOW_MS) {
      res.status(400).send({ error: 'Refund window has expired. Refunds are only available within 2 hours of purchase.' });
      return;
    }

    // Reset pro status first so user can't use Pro while refund is processing.
    // If the Razorpay refund call fails, we restore Pro status.
    await User.update(
      [
        [User.ACODE_PRO, 0],
        [User.PRO_PURCHASE_TOKEN, null],
        [User.PRO_PURCHASED_AT, null],
      ],
      [User.ID, user.id],
    );

    try {
      await getRazorpay().payments.refund(purchaseToken, {
        speed: 'normal',
      });
    } catch (refundErr) {
      const isAlreadyRefunded =
        refundErr?.error?.code === 'BAD_REQUEST_ERROR' && refundErr?.error?.description === 'The payment has been fully refunded already';

      if (isAlreadyRefunded) {
        log.info('Acode Pro was already refunded', { user: user.id });
        markRefunding(purchaseToken).catch((err) => log.error('Acode Pro order not marked as refunding', { error: err, user: user.id }));
        res.send({ success: true, message: 'This payment was already refunded.' });
        return;
      }

      // Razorpay refund failed — restore Pro status so user isn't left in limbo
      log.error('Acode Pro refund failed at Razorpay', { error: refundErr, user: user.id });
      await User.update(
        [
          [User.ACODE_PRO, 1],
          [User.PRO_PURCHASE_TOKEN, purchaseToken],
          [User.PRO_PURCHASED_AT, purchasedAt],
        ],
        [User.ID, user.id],
      );
      res.status(500).send({ error: 'Refund failed at payment gateway. Please try again or contact support.' });
      return;
    }

    markRefunding(purchaseToken).catch((err) => log.error('Acode Pro order not marked as refunding', { error: err, user: user.id }));

    res.send({ success: true, message: 'Refund initiated. It may take 5-7 business days to reflect.' });
  } catch (error) {
    log.error('Acode Pro refund not processed', { error });
    res.status(500).send({ error: 'Failed to process refund' });
  }
});

/**
 * Refund a plugin purchase (within 2 hours of purchase, Razorpay only)
 * POST /api/razorpay/refund-plugin
 * Body: { orderId }
 */
router.post('/refund-plugin', async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const { orderId } = req.body;
    if (!orderId) {
      res.status(400).send({ error: 'Missing order ID' });
      return;
    }

    // Fetch the full order (including token which is not in minColumns)
    const [order] = await Order.for('internal').get([Order.ID, orderId]);
    if (!order) {
      res.status(404).send({ error: 'Order not found' });
      return;
    }

    if (order.user_id !== user.id) {
      res.status(403).send({ error: 'Forbidden' });
      return;
    }

    if (Number(order.state) !== Order.STATE_PURCHASED) {
      res.status(400).send({ error: 'Order is not in purchased state' });
      return;
    }

    if (order.provider !== 'razorpay') {
      res
        .status(400)
        .send({ error: 'Only Razorpay purchases can be refunded here. For Google Play purchases, request a refund through Google Play.' });
      return;
    }

    if (!order.token) {
      res.status(400).send({ error: 'No payment token found. Please contact support.' });
      return;
    }

    const elapsed = Date.now() - parseDbTime(order.created_at).getTime();
    if (elapsed > REFUND_WINDOW_MS) {
      res.status(400).send({ error: 'Refund window has expired. Refunds are only available within 2 hours of purchase.' });
      return;
    }

    // Issue full refund via Razorpay
    try {
      await getRazorpay().payments.refund(order.token, {
        speed: 'normal',
      });
    } catch (refundErr) {
      const isAlreadyRefunded =
        refundErr?.error?.code === 'BAD_REQUEST_ERROR' && refundErr?.error?.description === 'The payment has been fully refunded already';
      if (!isAlreadyRefunded) throw refundErr;

      log.info('Plugin was already refunded', { purchase: order.id, user: user.id, plugin: order.plugin_id });
    }

    // Update order state to canceled and zero out amount
    await Order.update(
      [
        [Order.STATE, Order.STATE_CANCELED],
        [Order.AMOUNT, 0],
      ],
      [Order.ID, order.id],
    );

    markRefunding(order.token).catch((err) =>
      log.error('Plugin order not marked as refunding', { error: err, purchase: order.id, user: user.id, plugin: order.plugin_id }),
    );

    res.send({ success: true, message: 'Refund initiated. It may take 5-7 business days to reflect.' });
  } catch (error) {
    log.error('Plugin refund not processed', { error });
    res.status(500).send({ error: 'Failed to process refund' });
  }
});

/**
 * Get user's currency configuration based on IP geolocation.
 * Used by the client to configure currency display globally without per-plugin calls.
 * GET /api/razorpay/currency-config
 */
router.get('/currency-config', async (req, res) => {
  try {
    const { preferred } = req.query;

    if (preferred) {
      const upper = preferred.toUpperCase();
      const entry = CURRENCIES[upper];

      if (!entry) {
        res.status(400).send({ error: `Unknown currency: ${preferred}` });
        return;
      }

      if (!entry.supported) {
        res.status(400).send({ error: `Currency ${upper} is not supported by the payment provider` });
        return;
      }

      res.cookie('preferred_currency', upper, {
        secure: true,
        httpOnly: false,
        expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365 * 10),
      });

      res.send(entry);
      return;
    }

    res.send(detectUserCurrency(req));
  } catch (error) {
    log.error('Currency not loaded', { error });
    res.status(500).send({ error: 'Failed to fetch currency config' });
  }
});

router.get('/currencies', (_req, res) => {
  try {
    res.send(getAllCurrencies());
  } catch (error) {
    log.error('Currencies not loaded', { error });
    res.status(500).send({ error: 'Failed to fetch currencies' });
  }
});

router.post('/cancel-order', async (req, res) => {
  try {
    const user = await getWebLoggedInUser(req);
    if (!user) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }

    const { razorpayOrderId } = req.body;
    if (!razorpayOrderId) {
      res.status(400).send({ error: 'Order ID is required' });
      return;
    }

    const [order] = await RazorpayOrder.get(
      [RazorpayOrder.ID, RazorpayOrder.STATUS, RazorpayOrder.USER_ID],
      [RazorpayOrder.RAZORPAY_ORDER_ID, razorpayOrderId],
    );

    if (!order) {
      res.status(404).send({ error: 'Order not found' });
      return;
    }

    if (String(order.user_id) !== String(user.id)) {
      res.status(403).send({ error: 'Forbidden' });
      return;
    }

    if (order.status !== RazorpayOrder.STATUS_CREATED && order.status !== RazorpayOrder.STATUS_PENDING) {
      res.status(400).send({ error: 'Only pending orders can be cancelled' });
      return;
    }

    await RazorpayOrder.update([[RazorpayOrder.STATUS, RazorpayOrder.STATUS_CANCELLED]], [RazorpayOrder.RAZORPAY_ORDER_ID, razorpayOrderId]);

    const [verify] = await RazorpayOrder.get([RazorpayOrder.STATUS], [RazorpayOrder.RAZORPAY_ORDER_ID, razorpayOrderId]);

    if (!verify || verify.status !== RazorpayOrder.STATUS_CANCELLED) {
      log.error('Order still not cancelled after the update', { order: order.id, status: verify?.status, user: user.id });
      res.status(500).send({ error: 'Failed to cancel order. Please try again.' });
      return;
    }

    log.info('Order cancelled', { order: order.id, user: user.id });
    res.send({ success: true, message: 'Order cancelled', status: verify.status });
  } catch (error) {
    log.error('Order not cancelled', { error });
    res.status(500).send({ error: 'Failed to cancel order' });
  }
});

module.exports = router;
