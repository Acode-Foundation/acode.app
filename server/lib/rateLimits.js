const crypto = require('node:crypto');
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

/**
 * By login instead of account, so that a stolen login can't use up the requests with which the owner would end it.
 * Not by the id of its row, because SQLite gives the id of a deleted row to the next login, also of another account.
 */
async function loginKey(req) {
  const session = await require('./helpers').getLoginSession(req);
  return session ? `login:${crypto.createHash('sha256').update(session.token).digest('base64url')}` : ipKeyGenerator(req.ip);
}

const TOO_MANY_REQUESTS = { error: 'Too many requests, please try again later.' };

function limiter(limit, windowMinutes, options = {}) {
  return rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: createUserOrIpKey(getRequesterSession),
    message: TOO_MANY_REQUESTS,
    ...options,
  });
}

/**
 * Counts what failed per client, for `failureLimiter` and `purchaseLookupLimiter`. What is still going could fail too. If it
 * could use up the limit, the next one waits for it, so nobody gets more tries by sending all at once.
 * @param {number} limit
 * @param {number} windowMinutes from the first failure
 * @param {number} [maxWaiting] how many may wait per client; more are refused for a second, so that the memory has a limit
 * @returns {(key: string) => Promise<{ retryAfter: number, done?: undefined } | { done: (failed: boolean) => void }>} Without
 * `done` the client is blocked for `retryAfter` seconds. Else call `done` exactly once.
 */
function failureCounter(limit, windowMinutes, maxWaiting = Infinity) {
  const windowMs = windowMinutes * 60 * 1000;
  /** @type {Map<string, { failures: number, resetAt: number, running: number, waiting: Array<() => void> }>} */
  const clients = new Map();
  let nextCleanup = 0;

  function find(key) {
    const now = Date.now();
    if (now >= nextCleanup) {
      nextCleanup = now + windowMs;
      for (const [other, { resetAt, running, waiting }] of clients) {
        if (now >= resetAt && !running && !waiting.length) clients.delete(other);
      }
    }
    if (!clients.has(key)) clients.set(key, { failures: 0, resetAt: 0, running: 0, waiting: [] });
    return clients.get(key);
  }

  function isBlocked(client) {
    if (Date.now() >= client.resetAt) client.failures = 0;
    return client.failures >= limit;
  }

  return async (key) => {
    const client = find(key);
    while (!isBlocked(client) && client.failures + client.running >= limit) {
      if (client.waiting.length >= maxWaiting) return { retryAfter: 1 };
      await new Promise((resolve) => client.waiting.push(resolve));
    }
    // At least a second: the window can end between the two looks at the clock, and 0 must not be taken for a free place.
    if (isBlocked(client)) return { retryAfter: Math.max(1, Math.ceil((client.resetAt - Date.now()) / 1000)) };

    client.running++;
    return {
      done(failed) {
        client.running--;
        if (failed) {
          if (!client.failures) client.resetAt = Date.now() + windowMs;
          client.failures++;
        }
        for (const resume of client.waiting.splice(0)) resume();
      },
    };
  };
}

function tooManyRequests(res, retryAfter) {
  res.set('Retry-After', String(retryAfter));
  res.status(429).send(TOO_MANY_REQUESTS);
}

/**
 * Refuses a client after a number of failed requests. With `skipSuccessfulRequests`, a request counts as failed until it is
 * answered, so many at once with the right password would lock an address. Here it counts once it has failed.
 * @param {number} limit
 * @param {number} windowMinutes from the first failure
 */
function failureLimiter(limit, windowMinutes) {
  const enter = failureCounter(limit, windowMinutes);

  return async (req, res, next) => {
    const place = await enter(await sessionKey(req));
    if (!place.done) {
      // Not answered if it left while it waited.
      if (!req.socket.destroyed) tooManyRequests(res, place.retryAfter);
      return;
    }
    if (req.socket.destroyed) {
      place.done(false);
      return;
    }

    res.once('close', () => {
      // Who left before the answer learned nothing from it, and neither did who got an error of the server.
      place.done(res.writableFinished && res.statusCode >= 400 && res.statusCode < 500);
    });
    next();
  };
}

/**
 * For routes that ask Google Play about a purchase token of anyone, without an account. Every lookup uses up the daily quota
 * of the Play Developer API, and without it no purchase can be verified or acknowledged. Call it right before the lookup, so
 * that only requests which reach Google count: `const finish = await purchaseLookupLimiter(req, res)`. Without `finish` the
 * request is answered with 429. Else call `finish(refused)` once after the lookup, which keeps its place until then, so
 * give the lookup a timeout.
 *
 * By address, because the app sends these requests without a session, and many people share one of a carrier:
 * - Refused lookups: a token is only refused when it was made up, refunded or is of another product, so nobody has many.
 *   An error of Google or of this server is not one (`isRefusedByGooglePlay`), or an outage would lock out real buyers.
 * - All lookups: also a valid token is looked up at every download. The app sends one lookup per purchase, and one per
 *   install or update of a paid plugin.
 * @param {number} limit lookups per window
 * @param {number} refusedLimit refused lookups per window
 * @param {number} windowMinutes
 * @param {(req: object) => string | Promise<string>} [keyOf] by address without it
 */
function createPurchaseLookupLimiter(limit, refusedLimit, windowMinutes, keyOf = (req) => ipKeyGenerator(req.ip)) {
  // The key is found once per lookup, because it can need the session.
  const keys = new WeakMap();
  const all = limiter(limit, windowMinutes, { keyGenerator: (req) => keys.get(req) });
  // As many may wait as the other limit lets through, which comes after the wait and so can't bound it.
  const enter = failureCounter(refusedLimit, windowMinutes, limit);

  return async (req, res) => {
    const key = await keyOf(req);
    keys.set(req, key);
    // First, so that what is blocked for refused lookups doesn't use up the other limit, which would go on after this one ended.
    const place = await enter(key);
    if (!place.done) {
      tooManyRequests(res, place.retryAfter);
      return null;
    }

    let allowed = false;
    try {
      await all(req, res, (error) => {
        if (error) throw error;
        allowed = true;
      });
    } finally {
      if (!allowed) place.done(false);
    }
    return allowed ? place.done : null;
  };
}

function publicReadLimiter() {
  return limiter(600, 1, {
    keyGenerator: (req) => ipKeyGenerator(req.ip),
    handler: (req, res) => {
      res.set('Cache-Control', 'no-store').status(429);
      if (/\.svg$/i.test(req.path || '')) {
        res.type('image/svg+xml').send(renderBadge('plugin', 'rate limited', '#9f3737'));
      } else {
        res.send(TOO_MANY_REQUESTS);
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
  // The first counts every sign-in, because each check of a password keeps the server busy for about 0.1 seconds. Many people
  // can share an address. In the second only failed ones count, so people who sign in often aren't locked out.
  loginLimiter: [limiter(100, 15, { keyGenerator: sessionKey }), failureLimiter(10, 15)],
  passwordChangeLimiter: limiter(10, 15, { keyGenerator: loginKey }),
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
  // 10 refused tokens are far more than a person has, and 60 lookups are enough for the buyers behind one address of a
  // carrier, since few plugins are paid. So one address can use 5,760 lookups a day in each worker, a small part of the quota.
  purchaseLookupLimiter: createPurchaseLookupLimiter(60, 10, 15),
  // The same for the saved Google Play orders of an account, which are looked up at every download of a paid plugin. By
  // account, so that a buyer who downloads in a loop uses up neither the quota nor the lookups of others at the address.
  // An order is refused once, because it is cancelled then.
  accountPurchaseLookupLimiter: createPurchaseLookupLimiter(60, 10, 15, sessionKey),
  // Only the stores send these, from few addresses. They send again later what was refused.
  storeNotificationLimiter: limiter(600, 1, {
    keyGenerator: (req) => ipKeyGenerator(req.ip),
  }),
  // The app checks at start and collects changes for a few seconds before it sends them.
  settingsSyncLimiter: limiter(120, 15),
};
