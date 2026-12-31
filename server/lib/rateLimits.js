const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { renderBadge } = require('./pluginBadge');

/**
 * Bucket key for a request. Signed-in users are keyed by account, so developers
 * behind one IP (an office, a carrier NAT) don't share a bucket. Only a token
 * that matches a live login session counts; made-up tokens fall back to the
 * client IP, so rotating them doesn't buy a fresh bucket.
 * @param {(req: object) => Promise<{ user_id: number } | null>} lookupSession
 */
function createUserOrIpKey(lookupSession) {
  return async (req) => {
    const session = await lookupSession(req).catch(() => null);
    return session ? `user:${session.user_id}` : ipKeyGenerator(req.ip);
  };
}

/**
 * API-key requests are bucketed by the key owner, so CI runners that share an IP
 * don't throttle each other. Requests with a rejected key fall back to the IP.
 * @param {object} req
 */
async function getRequesterSession(req) {
  const { getApiKeyAuth } = require('./apiKeyAuth');
  const { getLoginSession } = require('./helpers');
  const apiKey = await getApiKeyAuth(req);
  if (apiKey) return apiKey.key ? { user_id: apiKey.key.user_id } : null;
  return getLoginSession(req);
}

/** For routes that only accept a login session: a key in the request, valid or not, must not choose another bucket. */
const sessionKey = createUserOrIpKey((req) => require('./helpers').getLoginSession(req));

function limiter(limit, windowMinutes, options = {}) {
  return rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: createUserOrIpKey(getRequesterSession),
    message: { error: 'Too many requests, please try again later.' },
    ...options,
  });
}

function publicReadLimiter() {
  return limiter(600, 1, {
    keyGenerator: (req) => ipKeyGenerator(req.ip),
    handler: (req, res) => {
      res.set('Cache-Control', 'no-store').status(429);
      if (/\.svg$/i.test(req.path || '')) {
        res.type('image/svg+xml').send(renderBadge('plugin', 'rate limited', '#9f3737'));
      } else {
        res.send({ error: 'Too many requests, please try again later.' });
      }
    },
  });
}

module.exports = {
  createUserOrIpKey,
  pluginStatsLimiter: publicReadLimiter(),
  ogImageLimiter: publicReadLimiter(),
  // Lists show dozens of icons at once, and app users share carrier IPs.
  pluginIconLimiter: limiter(3000, 1, {
    keyGenerator: (req) => ipKeyGenerator(req.ip),
  }),
  // Shared-IP allowance, before database access; spoofable bot/prefetch headers get no exemption.
  // Like the other limiters, this quota is per process and resets on restart.
  promotionRedirectLimiter: limiter(120, 1, {
    keyGenerator: (req) => ipKeyGenerator(req.ip),
  }),
  // Bounds the writes from a public list. Over the limit, promotions are still served but not counted.
  promotionRequestLimiter: limiter(600, 1, {
    keyGenerator: (req) => ipKeyGenerator(req.ip),
    handler: (req, _res, next) => {
      req.skipPromotionCount = true;
      next();
    },
  }),
  // Each visitor sends up to three at once, and app users share carrier IPs.
  promotionImpressionLimiter: limiter(600, 1, {
    keyGenerator: (req) => ipKeyGenerator(req.ip),
  }),
  // Anonymous counts from the app, which often shares carrier IPs.
  proEventLimiter: limiter(120, 1, {
    keyGenerator: (req) => ipKeyGenerator(req.ip),
  }),
  // Sponsor pages load many logos at once, and the app loads them from shared carrier IPs.
  sponsorImageLimiter: limiter(600, 1, {
    keyGenerator: (req) => ipKeyGenerator(req.ip),
  }),
  // Browsers load it once per page, and app users share carrier IPs.
  manifestLimiter: limiter(600, 1, {
    keyGenerator: (req) => ipKeyGenerator(req.ip),
  }),
  // Bound receipt verification work without loading a login session for native buyers.
  sponsorRegisterLimiter: limiter(20, 15, {
    keyGenerator: (req) => ipKeyGenerator(req.ip),
  }),
  // Sponsoring needs no account. Each attempt decodes a logo and creates an order, and both are kept for days.
  sponsorOrderLimiter: [limiter(20, 15), limiter(60, 24 * 60)],
  // A signature stays valid, and each check asks Razorpay. Over the limit, the webhook still activates what was paid.
  sponsorVerifyLimiter: limiter(60, 15, {
    keyGenerator: (req) => ipKeyGenerator(req.ip),
  }),
  appAuthCodeLimiter: limiter(process.env.NODE_ENV === 'development' ? 200 : 20, 15),
  appTokenExchangeLimiter: limiter(process.env.NODE_ENV === 'development' ? 400 : 120, 15, {
    keyGenerator: (req) => ipKeyGenerator(req.ip),
  }),
  // Unsealed OAuth cookies/state must not create fresh buckets or trigger session lookups.
  createOAuthCallbackLimiter: (handler) => limiter(120, 15, { keyGenerator: (req) => ipKeyGenerator(req.ip), handler }),
  // Start/completion use account-or-IP; callbacks can use only a verified sealed flow.
  createAppleSignInLimiter: (handler) => limiter(120, 15, { handler }),
  createAppleCallbackLimiter: (handler, flowKey) =>
    limiter(120, 15, {
      keyGenerator: (req) => flowKey(req) || ipKeyGenerator(req.ip),
      handler,
    }),
  appleUnlinkLimiter: limiter(5, 10),
  // Each request emails a sign-up or password reset code.
  emailCodeLimiter: limiter(5, 10),
  // Sign-up and password reset check an emailed code.
  emailCodeCheckLimiter: limiter(20, 15),
  // Only failed sign-ins count in the first, so people who sign in often aren't locked out. The second counts all of them,
  // because each check of a password keeps the server busy for about 0.1 seconds. Many people can share an address.
  loginLimiter: [limiter(10, 15, { skipSuccessfulRequests: true }), limiter(100, 15)],
  passwordChangeLimiter: limiter(10, 15, { keyGenerator: sessionKey }),
  accountDeletionCodeLimiter: limiter(5, 10),
  accountDeletionLimiter: limiter(5, 10),
  apiKeyCodeLimiter: limiter(5, 10),
  apiKeyCreateLimiter: limiter(10, 10),
  // Each upload is unzipped and run through the plugin scanner.
  pluginUploadLimiter: limiter(10, 15),
  // Each review or reply emails the plugin author or the reviewer, also when it only changes.
  reviewLimiter: [limiter(30, 15, { keyGenerator: sessionKey }), limiter(150, 24 * 60, { keyGenerator: sessionKey })],
  // Admin moderation and deletion touch plugin files on disk.
  pluginAdminLimiter: limiter(120, 15),
  pluginTransferLimiter: limiter(10, 15),
  // Scan history reads several plugin_scan rows (with full reports for admins).
  pluginScanReadLimiter: limiter(300, 15),
  // Each request decodes a receipt, and each one that is accepted emails the admins.
  proLinkLimiter: [limiter(20, 15, { keyGenerator: sessionKey }), limiter(5, 24 * 60, { skipFailedRequests: true, keyGenerator: sessionKey })],
  // Each purchase is looked up in its store.
  purchaseLinkLimiter: limiter(30, 15, { keyGenerator: sessionKey }),
  // Only the stores send these, from few addresses. They send again later what was refused.
  storeNotificationLimiter: limiter(600, 1, {
    keyGenerator: (req) => ipKeyGenerator(req.ip),
  }),
  // The app checks at start and collects changes for a few seconds before it sends them.
  settingsSyncLimiter: limiter(120, 15),
};
