import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import * as rateLimit from 'express-rate-limit';
import * as pluginBadge from '../../server/lib/pluginBadge';

const module = { exports: {} };
const getLoginSession = vi.fn(async () => null);
const getApiKeyAuth = vi.fn(async () => null);
vm.runInNewContext(fs.readFileSync(new URL('../../server/lib/rateLimits.js', import.meta.url), 'utf8'), {
  module,
  // The clock of the tests, which they can set.
  Date: { now: () => Date.now() },
  process: { env: {} },
  require(name) {
    if (name === 'node:crypto') return crypto;
    if (name === 'express-rate-limit') return rateLimit;
    if (name === './pluginBadge') return pluginBadge;
    if (name === './helpers') return { getLoginSession };
    if (name === './apiKeyAuth') return { getApiKeyAuth };
    throw new Error(`Unmocked dependency: ${name}`);
  },
});

it.each([
  ['promotion', module.exports.promotionRedirectLimiter, 120],
  ['promotion impressions', module.exports.promotionImpressionLimiter, 600],
  ['OAuth callback', module.exports.createOAuthCallbackLimiter((_req, res) => res.status(429).send({ error: 'Rate limited' })), 120],
  ['plugin stats', module.exports.pluginStatsLimiter, 600],
  ['OG images', module.exports.ogImageLimiter, 600],
  ['sponsor registration', module.exports.sponsorRegisterLimiter, 20],
  ['sponsor verification', module.exports.sponsorVerifyLimiter, 60],
  ['Pro events', module.exports.proEventLimiter, 120],
])('limits %s requests without session lookups or header-based bypasses', async (_label, limiter, limit) => {
  const downstream = vi.fn();
  const send = async (ip, headers = {}, method = 'GET', extension = 'svg') => {
    const statsPath = extension ? `/test.plugin/rating.${extension}` : '/test.plugin';
    const req = {
      ip,
      method,
      headers,
      path: _label === 'plugin stats' ? statsPath : '/',
      cookies: { token: headers.authorization },
    };
    const res = {
      setHeader: vi.fn(),
      set: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      append: vi.fn(),
      status: vi.fn().mockReturnThis(),
      send: vi.fn(),
    };
    const next = vi.fn((error) => {
      if (!error) downstream();
    });
    await limiter(req, res, next);
    if (next.mock.calls.length) expect(next).toHaveBeenCalledWith();
    return { res, next };
  };
  for (let i = 0; i < limit; i++) {
    const { next } = await send('203.0.113.50', { authorization: `Bearer token-${i}` });
    expect(next).toHaveBeenCalledOnce();
  }
  for (const [headers, method, extension] of [
    [{ authorization: 'Bearer different-token' }, 'GET'],
    [{ 'sec-purpose': 'prefetch' }, 'GET'],
    [{ 'user-agent': 'Googlebot' }, 'GET'],
    [{}, 'HEAD'],
    [{}, 'GET', 'SVG'],
    [{}, 'GET', null],
  ]) {
    const { res, next } = await send('203.0.113.50', headers, method, extension);
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', expect.any(String));
    if (_label === 'plugin stats' && extension !== null) {
      expect(res.type).toHaveBeenCalledWith('image/svg+xml');
      expect(res.send).toHaveBeenCalledWith(expect.stringContaining('<title>Acode Plugin: rate limited</title>'));
    } else if (_label === 'plugin stats') {
      expect(res.send).toHaveBeenCalledWith({ error: 'Too many requests, please try again later.' });
      expect(res.type).not.toHaveBeenCalled();
    }
    expect(next).not.toHaveBeenCalled();
  }
  expect(downstream).toHaveBeenCalledTimes(limit);
  const other = await send('203.0.113.51');
  expect(other.next).toHaveBeenCalledOnce();
  expect(getLoginSession).not.toHaveBeenCalled();
  expect(getApiKeyAuth).not.toHaveBeenCalled();
});
const { createUserOrIpKey } = module.exports;

describe('rate limit keys', () => {
  const sessions = { valid: { user_id: 42 } };
  const keyFor = createUserOrIpKey(async (req) => sessions[req.cookies?.token] || null);

  it('keys signed-in requests by account, not by token', async () => {
    expect(await keyFor({ cookies: { token: 'valid' }, ip: '203.0.113.5' })).toBe('user:42');
  });

  it('falls back to the IP for unknown or missing tokens', async () => {
    const forged = await Promise.all(['forged-1', 'forged-2', undefined].map((token) => keyFor({ cookies: { token }, ip: '203.0.113.5' })));
    expect(new Set(forged).size).toBe(1);
    expect(forged[0]).not.toMatch(/^user:/);
  });

  it('groups IPv6 clients by subnet', async () => {
    const a = await keyFor({ cookies: {}, ip: '2001:db8:abcd:12::1' });
    const b = await keyFor({ cookies: {}, ip: '2001:db8:abcd:12::ffff' });
    expect(a).toBe(b);
  });

  it('treats a failing session lookup as anonymous', async () => {
    const failing = createUserOrIpKey(() => Promise.reject(new Error('db busy')));
    expect(await failing({ cookies: { token: 'valid' }, ip: '203.0.113.5' })).not.toMatch(/^user:/);
  });
});

it('keeps serving promotions past the request limit, without counting them', async () => {
  const send = async () => {
    const req = { ip: '203.0.113.60', method: 'GET', headers: {}, path: '/' };
    const res = { setHeader: vi.fn(), append: vi.fn(), status: vi.fn() };
    const next = vi.fn();
    await module.exports.promotionRequestLimiter(req, res, next);
    expect(next).toHaveBeenCalledExactlyOnceWith();
    expect(res.status).not.toHaveBeenCalled();
    return Boolean(req.skipPromotionCount);
  };
  for (let i = 0; i < 600; i++) expect(await send()).toBe(false);
  expect(await send()).toBe(true);
});

it.each([
  ['attempts to sponsor', module.exports.sponsorOrderLimiter, 20, 60],
  ['reviews and replies', module.exports.reviewLimiter, 30, 150],
])('limits %s in a quarter of an hour and in a day', async (_name, limiters, perQuarter, perDay) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const send = async () => {
    for (const limiter of limiters) {
      const res = { setHeader: vi.fn(), append: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn() };
      const next = vi.fn();
      await limiter({ ip: '203.0.113.70', method: 'POST', headers: {}, path: '/' }, res, next);
      if (!next.mock.calls.length) return false;
    }
    return true;
  };
  const allowed = async (attempts) => {
    let count = 0;
    for (let i = 0; i < attempts; i++) count += Number(await send());
    return count;
  };
  const quarters = [];
  const full = perDay / perQuarter;
  for (let i = 0; i <= full; i++) {
    quarters.push(await allowed(perQuarter + 5));
    vi.advanceTimersByTime(15 * 60 * 1000);
  }
  expect(quarters).toEqual([...Array(full).fill(perQuarter), 0]);
  vi.advanceTimersByTime(24 * 60 * 60 * 1000);
  expect(await allowed(1)).toBe(1);
  vi.useRealTimers();
});

it.each([
  ['is made up', { status: 401, error: 'Invalid API key.' }],
  ['belongs to another account', { key: { user_id: 8 } }],
])('counts reviews of the signed-in account, also with an API key that %s', async (_name, apiKeyAuth) => {
  const [limiter] = module.exports.reviewLimiter;
  getLoginSession.mockResolvedValue({ user_id: 7 });
  const send = async () => {
    const res = { setHeader: vi.fn(), append: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn() };
    const next = vi.fn();
    await limiter({ ip: '203.0.113.80', method: 'POST', headers: {}, path: '/' }, res, next);
    return next.mock.calls.length === 1;
  };
  try {
    for (let i = 0; i < 30; i++) expect(await send()).toBe(true);
    getApiKeyAuth.mockResolvedValue(apiKeyAuth);
    expect(await send()).toBe(false);
  } finally {
    limiter.resetKey('user:7');
    getLoginSession.mockResolvedValue(null);
    getApiKeyAuth.mockResolvedValue(null);
  }
});

describe('purchase lookups at Google Play', () => {
  const { purchaseLookupLimiter } = module.exports;
  const quarter = 15 * 60 * 1000;
  let address = 0;
  let ip;
  const lookup = async (from = ip) => {
    const res = { setHeader: vi.fn(), append: vi.fn(), set: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn() };
    const finish = await purchaseLookupLimiter({ ip: from, method: 'POST', headers: {}, path: '/' }, res);
    return { finish, res };
  };
  const refuse = async (count) => {
    for (let i = 0; i < count; i++) (await lookup()).finish(true);
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    ip = `198.51.100.${++address}`;
  });
  afterEach(() => vi.useRealTimers());

  it('refuses an address after 10 refused lookups in a quarter of an hour, without looking up a session', async () => {
    await refuse(10);
    const { finish, res } = await lookup();
    expect(finish).toBeNull();
    expect(res.status).toHaveBeenCalledExactlyOnceWith(429);
    expect(res.send).toHaveBeenCalledExactlyOnceWith({ error: 'Too many requests, please try again later.' });
    expect(res.set).toHaveBeenCalledWith('Retry-After', '900');
    expect((await lookup('198.51.100.200')).finish).toBeTypeOf('function');

    vi.advanceTimersByTime(quarter);
    expect((await lookup()).finish).toBeTypeOf('function');
    expect(getLoginSession).not.toHaveBeenCalled();
    expect(getApiKeyAuth).not.toHaveBeenCalled();
  });

  it('does not count valid purchases as refused, but allows 60 lookups in a quarter of an hour', async () => {
    await refuse(9);
    for (let i = 0; i < 51; i++) (await lookup()).finish(false);
    const { finish, res } = await lookup();
    expect(finish).toBeNull();
    expect(res.status).toHaveBeenCalledExactlyOnceWith(429);
    expect(res.send).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(quarter);
    expect((await lookup()).finish).toBeTypeOf('function');
  });

  it('gives no more tries to lookups that are sent at once', async () => {
    const sent = Array.from({ length: 30 }, () => lookup());
    let refused = 0;
    let waiting = sent;
    while (waiting.length) {
      // Those that got a place are refused by Google, which lets the next ones in.
      const settled = await Promise.race([Promise.all(waiting.slice(0, 10)), new Promise((resolve) => setTimeout(resolve, 5))]);
      if (!settled) break;
      waiting = waiting.slice(10);
      for (const { finish } of settled) {
        if (!finish) continue;
        refused++;
        finish(true);
      }
    }
    expect(refused).toBe(10);
    expect((await Promise.all(sent)).filter(({ finish }) => !finish)).toHaveLength(20);
  });

  it('answers a blocked address also when its window ends between two looks at the clock', async () => {
    const start = Date.now();
    for (let early = 0; early < 12; early++) {
      ip = `198.51.100.${100 + early}`;
      vi.setSystemTime(start);
      await refuse(10);
      // Every look at the clock is a millisecond later, and one of these starts hits the end of the window.
      let now = start + quarter - early;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now++);
      try {
        const { finish, res } = await lookup();
        if (finish === null) {
          expect(res.status).toHaveBeenCalledExactlyOnceWith(429);
          expect(res.set).toHaveBeenCalledWith('Retry-After', '1');
        } else {
          expect(finish).toBeTypeOf('function');
          expect(res.status).not.toHaveBeenCalled();
        }
      } finally {
        clock.mockRestore();
      }
    }
  });

  it('does not let tries of a blocked address use up the limit of all lookups', async () => {
    await refuse(10);
    for (let i = 0; i < 70; i++) expect((await lookup()).finish).toBeNull();
    vi.advanceTimersByTime(quarter);
    for (let i = 0; i < 50; i++) (await lookup()).finish(false);
    expect((await lookup()).finish).toBeTypeOf('function');
  });

  it('lets no more than 60 lookups of an address wait for a place', async () => {
    const running = await Promise.all(Array.from({ length: 10 }, () => lookup()));
    const waiting = Array.from({ length: 60 }, () => lookup());
    // The next ones are answered at once, while the others still wait.
    for (let i = 0; i < 5; i++) {
      const { finish, res } = await lookup();
      expect(finish).toBeNull();
      expect(res.status).toHaveBeenCalledExactlyOnceWith(429);
      expect(res.set).toHaveBeenCalledWith('Retry-After', '1');
    }
    for (const { finish } of running) finish(false);
    let places = 0;
    for (let i = 0; i < waiting.length; i++) {
      const { finish } = await waiting[i];
      if (!finish) continue;
      places++;
      finish(false);
    }
    // 10 were running, so the limit of all lookups lets 50 of those that waited through.
    expect(places).toBe(50);
  });

  it('gives the place back when the limit of all lookups refuses', async () => {
    for (let i = 0; i < 60; i++) (await lookup()).finish(false);
    // More than the 10 places: none of them may be kept.
    for (let i = 0; i < 15; i++) expect((await lookup()).finish).toBeNull();
    vi.advanceTimersByTime(quarter);
    const sent = await Promise.all(Array.from({ length: 10 }, () => lookup()));
    for (const { finish } of sent) expect(finish).toBeTypeOf('function');
  });

  it('lets lookups that waited for others go on if those were valid purchases', async () => {
    const sent = Array.from({ length: 12 }, () => lookup());
    for (const { finish } of await Promise.all(sent.slice(0, 10))) finish(false);
    for (const { finish } of await Promise.all(sent.slice(10))) expect(finish).toBeTypeOf('function');
  });
});

it('counts the lookups of saved orders by account, not by address', async () => {
  const { accountPurchaseLookupLimiter } = module.exports;
  const lookup = async (ip) => {
    const res = { setHeader: vi.fn(), append: vi.fn(), set: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn() };
    return { finish: await accountPurchaseLookupLimiter({ ip, method: 'GET', headers: {}, path: '/' }, res), res };
  };
  getLoginSession.mockResolvedValue({ user_id: 71 });
  try {
    for (let i = 0; i < 10; i++) (await lookup(`198.51.100.${210 + i}`)).finish(true);
    const { finish, res } = await lookup('198.51.100.230');
    expect(finish).toBeNull();
    expect(res.status).toHaveBeenCalledExactlyOnceWith(429);
    // One look at the session per lookup.
    expect(getLoginSession).toHaveBeenCalledTimes(11);
    getLoginSession.mockResolvedValue({ user_id: 72 });
    expect((await lookup('198.51.100.230')).finish).toBeTypeOf('function');
  } finally {
    getLoginSession.mockResolvedValue(null);
  }
});

describe('failed sign-ins', () => {
  const [, limiter] = module.exports.loginLimiter;
  const signIn = async (statusCode, ip) => {
    const req = { ip, cookies: {}, headers: {}, socket: { destroyed: false } };
    const res = { statusCode: 200, writableFinished: false, set: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn() };
    res.once = (_event, listener) => {
      res.close = listener;
    };
    const next = vi.fn();
    await limiter(req, res, next);
    if (next.mock.calls.length) {
      res.statusCode = statusCode;
      res.writableFinished = true;
      res.close();
    }
    return { res, allowed: next.mock.calls.length === 1 };
  };

  it('refuses an address after 10 failed sign-ins, and counts neither successful ones nor errors of the server', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const ip = '198.51.100.240';
      for (const status of [200, 500, 503]) {
        for (let i = 0; i < 10; i++) expect((await signIn(status, ip)).allowed).toBe(true);
      }
      for (let i = 0; i < 10; i++) expect((await signIn(401, ip)).allowed).toBe(true);
      const { res, allowed } = await signIn(401, ip);
      expect(allowed).toBe(false);
      expect(res.status).toHaveBeenCalledExactlyOnceWith(429);
      expect(res.set).toHaveBeenCalledWith('Retry-After', '900');
      expect((await signIn(401, '198.51.100.241')).allowed).toBe(true);
      vi.advanceTimersByTime(15 * 60 * 1000);
      expect((await signIn(401, ip)).allowed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers or lets in a blocked address also when its window ends between two looks at the clock', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = Date.now();
      for (let early = 0; early < 12; early++) {
        const ip = `198.51.100.${150 + early}`;
        vi.setSystemTime(start);
        for (let i = 0; i < 10; i++) await signIn(401, ip);
        let now = start + 15 * 60 * 1000 - early;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now++);
        try {
          // Without a place, closing the response would throw.
          const { res, allowed } = await signIn(200, ip);
          if (!allowed) expect(res.status).toHaveBeenCalledExactlyOnceWith(429);
        } finally {
          clock.mockRestore();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
