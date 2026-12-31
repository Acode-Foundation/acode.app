import express from 'express';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import createAppStoreSigner from './fixtures/appStoreSigner.cjs';
import loadWithDb from './fixtures/loadWithDb.cjs';

const fs = require('node:fs');
const { gzipSync } = require('node:zlib');
const { google } = require('googleapis');

const AUDIENCE = 'https://acode.app/api/store-notifications/google-play';
const EMAIL = 'play-push@acode.iam.gserviceaccount.com';
const GPA = 'GPA.1234-5678-9012-34567';
const REFUND_TIME = Date.UTC(2026, 11, 20);

const realFetch = globalThis.fetch;
const { readFileSync } = fs;
const keys = await generateKeyPair('RS256');
const strangerKeys = await generateKeyPair('RS256');
const apple = await createAppStoreSigner();
const stranger = await createAppStoreSigner();

let server;
let origin;
let googleKeys;
let lookUp;
let acknowledge;
let loaded;
let sendEmail;

beforeEach(async () => {
  vi.stubEnv('GOOGLE_PLAY_PUSH_AUDIENCE', AUDIENCE);
  vi.stubEnv('GOOGLE_PLAY_PUSH_EMAIL', EMAIL);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});

  const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'google', alg: 'RS256', use: 'sig' };
  googleKeys = vi.fn(async () => Response.json({ keys: [jwk] }));
  vi.stubGlobal('fetch', (url, options) => (String(url).startsWith('https://www.googleapis.com/') ? googleKeys() : realFetch(url, options)));

  apple.ocsp.answer = 'good';
  vi.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) =>
    String(file).endsWith('AppleRootCA-G3.cer') ? apple.root : readFileSync(file, ...args),
  );

  lookUp = vi.fn(async () => ({ data: { purchaseState: 0, acknowledgementState: 0 } }));
  acknowledge = vi.fn(async () => ({}));
  vi.spyOn(google, 'androidpublisher').mockReturnValue({ purchases: { products: { get: lookUp, acknowledge } } });

  // Fresh modules for every test, because they keep the keys of Google and the certificates of Apple that were checked.
  Object.assign(process.env, { ADMIN_EMAIL: 'admin@example.com', ADMIN_NAME: 'Admin', ADMIN_PASSWORD: 'x' });
  sendEmail = vi.fn(async () => {});
  loaded = loadWithDb(':memory:', { 'lib/sendEmail.js': sendEmail });
  const app = express();
  app.use('/api/store-notifications', loaded.load('apis/storeNotifications.js'));
  app.use(loaded.load('lib/errorHandler.js'));
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}/api/store-notifications`;
  // Loading the modules prints something too.
  for (const print of [console.log, console.warn, console.error]) print.mockClear();
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

afterAll(() => Promise.all([apple.close(), stranger.close()]));

function post(route, body, headers) {
  return realFetch(`${origin}/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function linkPro(store, purchaseId) {
  loaded.db.exec("INSERT INTO user (id, name, email, password) VALUES (50, 'Ann', 'ann@example.com', '')");
  loaded.load('entities/proLinkRequest.js').link({ userId: 50, store, purchaseId, purchasedAt: '2026-01-02' });
}
const hasPro = () => loaded.db.prepare('SELECT acode_pro FROM user WHERE id = 50').pluck().get();

/** Everything that was printed. */
const printed = () => [console.log, console.warn, console.error].flatMap(({ mock }) => mock.calls);
const line = (text) => [expect.stringMatching(new RegExp(`${RegExp.escape(text)}$`))];

it('limits the requests', async () => {
  const { headers } = await post('google-play', {});
  expect([...headers.keys()].join()).toMatch(/ratelimit/);
});

it('refuses a body that is much larger than a notification, also if it is compressed', async () => {
  const body = JSON.stringify({ signedPayload: 'a'.repeat(200_000) });
  for (const route of ['google-play', 'app-store']) {
    expect((await post(route, body)).status).toBe(413);
    const headers = { 'content-type': 'application/json', 'content-encoding': 'gzip' };
    expect((await realFetch(`${origin}/${route}`, { method: 'POST', headers, body: gzipSync(body) })).status).toBe(413);
  }
  expect(printed()).toEqual([]);
});

it('answers a body that isn’t valid JSON without printing it', async () => {
  for (const route of ['google-play', 'app-store']) {
    const response = await post(route, '{"secret": buyer@example.com');
    expect([response.status, await response.json()]).toEqual([400, { error: 'Bad Request' }]);
  }
  expect(printed()).toEqual([]);
});

describe('Google Play', () => {
  function pushToken({
    email = EMAIL,
    verified = true,
    audience = AUDIENCE,
    issuer = 'https://accounts.google.com',
    expires = '1h',
    key = keys,
  } = {}) {
    return new SignJWT({ email, email_verified: verified })
      .setProtectedHeader({ alg: 'RS256', kid: 'google' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime(expires)
      .sign(key.privateKey);
  }
  const envelope = (notification) => ({
    message: { data: Buffer.from(JSON.stringify(notification)).toString('base64'), messageId: '1' },
    subscription: 'projects/acode/subscriptions/play',
  });
  const voided = (orderId = GPA, change = {}) => ({
    version: '1.0',
    packageName: 'com.foxdebug.acodefree',
    eventTimeMillis: String(REFUND_TIME),
    voidedPurchaseNotification: { purchaseToken: 'token', orderId, productType: 2, refundType: 1, ...change },
  });
  async function push(body, token) {
    return (await post('google-play', body, { authorization: `Bearer ${token ?? (await pushToken())}` })).status;
  }

  it.each([
    ['of an order that nobody linked', voided('GPA.9999-9999-9999-99999')],
    ['of another app', { ...voided(), packageName: 'com.example' }],
    ['of a part of an order', voided(GPA, { refundType: 2 })],
    ['without an order', voided(undefined, { orderId: undefined })],
    ['that is a test', { version: '1.0', packageName: 'com.foxdebug.acodefree', testNotification: { version: '1.0' } }],
    [
      'about a purchase',
      {
        ...voided(),
        voidedPurchaseNotification: undefined,
        oneTimeProductNotification: { notificationType: 1, purchaseToken: 'token', sku: 'acode_pro_new' },
      },
    ],
    ['that is empty', null],
  ])('accepts a notification %s', async (_name, notification) => {
    expect(await push(envelope(notification))).toBe(204);
  });

  it.each([
    ['event=purchased product=acode_pro_new', { oneTimeProductNotification: { notificationType: 1, purchaseToken: 'token', sku: 'acode_pro_new' } }],
    ['event=cancelled product=plugin_1', { oneTimeProductNotification: { notificationType: 2, purchaseToken: 'token', sku: 'plugin_1' } }],
    ['event="type 9" product=plugin_1', { oneTimeProductNotification: { notificationType: 9, purchaseToken: 'token', sku: 'plugin_1' } }],
    ['event=refunded', { voidedPurchaseNotification: { purchaseToken: 'token', orderId: GPA, refundType: 1 } }],
    ['event="partly refunded"', { voidedPurchaseNotification: { purchaseToken: 'token', orderId: GPA, refundType: 2 } }],
    ['event=test', { testNotification: { version: '1.0' } }],
    ['event="refunded (type 9)"', { voidedPurchaseNotification: { purchaseToken: 'token', orderId: GPA, refundType: 9 } }],
    ['event=subscriptionNotification', { subscriptionNotification: { purchaseToken: 'token' } }],
    ['event=pendingRefundReviewNotification', { pendingRefundReviewNotification: { purchaseToken: 'token', orderId: GPA } }],
    ['event=unknown', {}],
  ])('logs %s without the order', async (event, content) => {
    lookUp.mockResolvedValue({ data: { purchaseState: 1, acknowledgementState: 0 } });
    const notification = { packageName: 'com.foxdebug.acodefree', eventTimeMillis: String(REFUND_TIME), ...content };
    expect(await push(envelope(notification))).toBe(204);
    expect(console.log.mock.calls).toEqual([line(`Google Play event  ${event} app=com.foxdebug.acodefree time=2026-12-20T00:00:00.000Z`)]);
  });

  it('still handles a refund without a time, and logs nothing that Google did not send', async () => {
    expect(await push(envelope(voided()), await pushToken({ key: strangerKeys }))).toBe(401);
    expect(console.log).not.toHaveBeenCalled();
    expect(await push(envelope({ ...voided(), eventTimeMillis: undefined }))).toBe(204);
    expect(console.log.mock.calls).toEqual([line('Google Play event  event=refunded app=com.foxdebug.acodefree time="unknown time"')]);
  });

  it('takes Pro from the account after a full refund only', async () => {
    linkPro('google_play', GPA);
    expect(await push(envelope(voided(GPA, { refundType: 2 })))).toBe(204);
    expect(hasPro()).toBe(1);
    expect(await push(envelope(voided()))).toBe(204);
    expect(hasPro()).toBe(0);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('asks for a refund again while Google can’t say whether the plugin is lost', async () => {
    loaded.load('entities/comment.js');
    loaded.db.pragma('foreign_keys = OFF');
    vi.spyOn(loaded.load('entities/plugin.js'), 'get').mockResolvedValue([{ sku: 'plugin_1' }]);
    loaded.db.exec("INSERT INTO purchase_order (package, amount, plugin_id, token, state) VALUES ('app', 1, 'one', 'token', 0)");
    const state = () => loaded.db.prepare('SELECT state FROM purchase_order').pluck().get();
    lookUp.mockRejectedValueOnce(Object.assign(new Error('secret'), { status: 500 }));
    expect(await push(envelope(voided()))).toBe(503);
    expect([state(), console.log.mock.calls]).toEqual([0, []]);
    lookUp.mockResolvedValue({ data: { purchaseState: 1 } });
    expect(await push(envelope(voided()))).toBe(204);
    expect(state()).toBe(1);
    // The Google account of the buyer was deleted, so Google only knows that it was refunded.
    loaded.db.exec('UPDATE purchase_order SET state = 0');
    lookUp.mockRejectedValue(Object.assign(new Error('secret'), { status: 410 }));
    expect(await push(envelope(voided()))).toBe(204);
    expect(state()).toBe(1);
  });

  it('does not ask again for a message that can’t be read', async () => {
    for (const body of [{ message: {} }, { message: { data: 'e30' } }, { message: { data: Buffer.from('{').toString('base64') } }]) {
      expect(await push(body)).toBe(204);
    }
  });

  it('asks to send everything again if the subscription sends no messages of Pub/Sub', async () => {
    for (const body of [{}, voided()]) expect(await push(body)).toBe(503);
    expect(console.error).toHaveBeenCalledWith(...line('error="Not a message of Pub/Sub. Is payload unwrapping turned on?"'));
  });

  it.each([
    ['signed by someone else', { key: strangerKeys }, 'Not sent by Google Play.'],
    ['of another service account', { email: 'stranger@evil.iam.gserviceaccount.com' }, 'Signed by Google, but not for this webhook (email).'],
    ['with an address that isn’t verified', { verified: false }, 'Signed by Google, but not for this webhook (email).'],
    ['for another website', { audience: 'https://example.com' }, 'Signed by Google, but not for this webhook (aud).'],
    ['of another issuer', { issuer: 'https://example.com' }, 'Signed by Google, but not for this webhook (iss).'],
    ['that has expired', { expires: '-6m' }, 'Signed by Google, but not for this webhook (exp).'],
  ])('refuses a token %s', async (_name, options, error) => {
    const response = await post('google-play', envelope(voided()), { authorization: `Bearer ${await pushToken(options)}` });
    expect([response.status, await response.json()]).toEqual([401, { error }]);
    expect(printed()).toEqual([]);
  });

  it('accepts a token that expired a moment ago, like the libraries of Google', async () => {
    expect(await push(envelope(voided()), await pushToken({ expires: '-1m' }))).toBe(204);
  });

  it('refuses a request without a token, or with one that isn’t signed', async () => {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const claims = { iss: 'https://accounts.google.com', aud: AUDIENCE, email: EMAIL, email_verified: true, exp: 9999999999 };
    expect((await post('google-play', envelope(voided()))).status).toBe(401);
    expect(await push(envelope(voided()), `${encode({ alg: 'none' })}.${encode(claims)}.`)).toBe(401);
    expect(await push(envelope(voided()), 'nonsense')).toBe(401);
  });

  it('asks Google to send it again while it can’t be checked, and accepts it then', async () => {
    googleKeys.mockResolvedValueOnce(new Response('', { status: 500 }));
    expect(await push(envelope(voided()))).toBe(503);
    googleKeys.mockResolvedValueOnce(Response.json({ error: 'try again' }));
    expect(await push(envelope(voided()))).toBe(503);
    googleKeys.mockRejectedValueOnce(new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNREFUSED' }) }));
    expect(await push(envelope(voided()))).toBe(503);
    expect(console.error).toHaveBeenLastCalledWith(...line('error="The keys of Google can’t be loaded right now." cause="TypeError ECONNREFUSED"'));
    vi.stubEnv('GOOGLE_PLAY_PUSH_EMAIL', '');
    expect(await push(envelope(voided()))).toBe(503);
    vi.stubEnv('GOOGLE_PLAY_PUSH_EMAIL', EMAIL);
    expect(await push(envelope(voided()))).toBe(204);
  });
});

describe('acknowledging a purchase on Google Play', () => {
  const PRODUCT = { packageName: 'com.foxdebug.acodefree', productId: 'plugin_1', token: 'secret-token' };
  const ALREADY_ACKNOWLEDGED = line(`Purchase was already acknowledged on Google Play  product=${PRODUCT.productId} app=${PRODUCT.packageName}`);
  const refusal = (status) => Object.assign(new Error(`${PRODUCT.token} refused`), { status, code: status });

  async function announce({ sku = PRODUCT.productId, notificationType = 1, age = 60_000 } = {}) {
    const product = { version: '1.0', notificationType, purchaseToken: PRODUCT.token, sku };
    const eventTimeMillis = String(Date.now() - age);
    const data = JSON.stringify({ version: '1.0', packageName: PRODUCT.packageName, eventTimeMillis, oneTimeProductNotification: product });
    const token = await new SignJWT({ email: EMAIL, email_verified: true })
      .setProtectedHeader({ alg: 'RS256', kid: 'google' })
      .setIssuer('https://accounts.google.com')
      .setAudience(AUDIENCE)
      .setExpirationTime('1h')
      .sign(keys.privateKey);
    const body = { message: { data: Buffer.from(data).toString('base64') } };
    return (await post('google-play', body, { authorization: `Bearer ${token}` })).status;
  }
  afterEach(() => expect(JSON.stringify(printed())).not.toContain(PRODUCT.token));

  it.each(['plugin_1', 'acode_pro_new', 'gold'])('acknowledges %s, and logs it', async (productId) => {
    expect(await announce({ sku: productId })).toBe(204);
    const options = { timeout: 4000, retryConfig: { noResponseRetries: 0 } };
    expect(lookUp).toHaveBeenCalledExactlyOnceWith({ ...PRODUCT, productId }, options);
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith({ ...PRODUCT, productId, requestBody: {} }, options);
    expect(console.log.mock.calls).toEqual([
      line(`Purchase acknowledged on Google Play  product=${productId} app=${PRODUCT.packageName}`),
      [expect.stringContaining(`Google Play event  event=purchased product=${productId} `)],
    ]);
  });

  it('leaves a purchase to the app for the first minute, without a line in the log', async () => {
    expect(await announce({ age: 50_000 })).toBe(425);
    expect(lookUp).not.toHaveBeenCalled();
    expect(printed()).toEqual([]);
    expect(await announce()).toBe(204);
    expect(acknowledge).toHaveBeenCalledOnce();
  });

  it('doesn’t look up a cancelled purchase', async () => {
    expect(await announce({ notificationType: 2, age: 0 })).toBe(204);
    expect(lookUp).not.toHaveBeenCalled();
  });

  it.each([
    ['acknowledged already', { purchaseState: 0, acknowledgementState: 1 }, [ALREADY_ACKNOWLEDGED]],
    ['cancelled or refunded', { purchaseState: 1, acknowledgementState: 0 }, []],
  ])('only logs it if it is %s', async (_name, data, lines) => {
    lookUp.mockResolvedValue({ data });
    expect(await announce()).toBe(204);
    expect(acknowledge).not.toHaveBeenCalled();
    expect(console.log.mock.calls).toEqual([...lines, [expect.stringContaining('Google Play event  event=purchased')]]);
  });

  it('has Google announce a completed purchase again while the lookup still says pending', async () => {
    lookUp.mockResolvedValueOnce({ data: { purchaseState: 2, acknowledgementState: 0 } });
    expect(await announce()).toBe(503);
    expect(acknowledge).not.toHaveBeenCalled();
    expect(await announce()).toBe(204);
    expect(acknowledge).toHaveBeenCalledOnce();
  });

  it.each([400, 409])('accepts a refusal (%s) if the app or another server was faster', async (status) => {
    lookUp.mockResolvedValueOnce({ data: { purchaseState: 0, acknowledgementState: 0 } });
    lookUp.mockResolvedValueOnce({ data: { purchaseState: 0, acknowledgementState: 1 } });
    acknowledge.mockRejectedValueOnce(refusal(status));
    expect(await announce()).toBe(204);
    expect(console.error).not.toHaveBeenCalled();
    expect(console.log.mock.calls).toEqual([ALREADY_ACKNOWLEDGED, [expect.stringContaining('Google Play event  event=purchased')]]);
  });

  it('gives up on a purchase that no longer exists', async () => {
    lookUp.mockRejectedValue(refusal(410));
    expect(await announce()).toBe(204);
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each([403, 404, 500, undefined])('has Google announce it again until it worked (%s)', async (status) => {
    lookUp.mockRejectedValueOnce(refusal(status));
    acknowledge.mockRejectedValueOnce(refusal(status));
    expect(await announce()).toBe(503);
    expect(acknowledge).not.toHaveBeenCalled();
    expect(await announce()).toBe(503);
    const failure = line(`error="A purchase can’t be acknowledged at Google Play right now." cause=${status ?? 'Error'}`);
    expect(console.error.mock.calls).toEqual([failure, failure]);
    expect(console.log).not.toHaveBeenCalled();
    expect(await announce()).toBe(204);
    expect(acknowledge).toHaveBeenCalledTimes(2);
  });
});

describe('App Store', () => {
  const PURCHASE = '2000000123456789';
  const APP = { bundleId: 'app.acode', appAppleId: 6815644799 };

  function payload(
    notificationType,
    { environment = 'Production', signer = apple, transactionSigner = signer, app, transaction, signedDate = REFUND_TIME } = {},
  ) {
    const signedTransactionInfo = transactionSigner.sign({
      productId: 'acode_pro_new',
      transactionId: PURCHASE,
      originalTransactionId: PURCHASE,
      bundleId: 'app.acode',
      environment,
      ...transaction,
    });
    const data = { ...APP, environment, ...app, ...(notificationType !== 'TEST' && { signedTransactionInfo }) };
    return signer.sign({ notificationType, notificationUUID: '1', version: '2.0', signedDate, data });
  }
  async function send(signedPayload) {
    const response = await post('app-store', { signedPayload });
    return response.status === 204 ? 204 : [response.status, (await response.json()).error];
  }
  const FORGED = [401, 'Not signed by the App Store.'];
  const NOT_FOR_US = [401, 'Signed by the App Store, but for another app or environment.'];
  const UNCHECKED = [503, 'The certificates of the App Store can’t be checked right now.'];

  it.each([
    ['ONE_TIME_CHARGE', 'event=ONE_TIME_CHARGE product=acode_pro_new'],
    ['REFUND', 'event=REFUND product=acode_pro_new'],
    ['REFUND_DECLINED', 'event=REFUND_DECLINED product=acode_pro_new'],
    ['TEST', 'event=TEST'],
  ])('logs %s in production and the sandbox without the purchase', async (type, event) => {
    expect(await send(payload(type))).toBe(204);
    expect(await send(payload(type, { environment: 'Sandbox' }))).toBe(204);
    expect(printed()).toEqual([
      line(`App Store event  ${event} environment=Production time=2026-12-20T00:00:00.000Z`),
      line(`App Store event  ${event} environment=Sandbox time=2026-12-20T00:00:00.000Z`),
    ]);
  });

  it('tells a purchase that is shared with the family from one that was paid', async () => {
    expect(await send(payload('ONE_TIME_CHARGE', { transaction: { inAppOwnershipType: 'FAMILY_SHARED' } }))).toBe(204);
    expect(console.log.mock.calls[0][0]).toContain('App Store event  event=ONE_TIME_CHARGE product="acode_pro_new (family sharing)" ');
  });

  it.each([
    ['appData', { appData: { ...APP, environment: 'Sandbox' } }],
    ['summary', { summary: { ...APP, environment: 'Sandbox' } }],
    ['externalPurchaseToken', { externalPurchaseToken: { ...APP, externalPurchaseId: 'SANDBOX_1' } }],
  ])('accepts one of the sandbox that is about its %s', async (_name, content) => {
    expect(await send(apple.sign({ notificationType: 'OTHER', signedDate: REFUND_TIME, ...content }))).toBe(204);
    expect(printed()).toEqual([line('App Store event  event=OTHER environment=Sandbox time=2026-12-20T00:00:00.000Z')]);
  });

  it('still logs a genuine one if its transaction can’t be read', async () => {
    expect(await send(payload('ONE_TIME_CHARGE', { transactionSigner: stranger }))).toBe(204);
    expect(printed()).toEqual([
      line('App Store event  event=ONE_TIME_CHARGE product="unreadable transaction" environment=Production time=2026-12-20T00:00:00.000Z'),
    ]);
  });

  it('asks for a refund again if its transaction can’t be read', async () => {
    const error = 'The transaction of a refund can’t be read right now.';
    expect(await send(payload('REFUND', { transactionSigner: stranger }))).toEqual([503, error]);
    expect(console.error.mock.calls).toEqual([[expect.stringMatching(/Store notification not handled {2}error="The transaction .*" cause=[A-Z_]+/)]]);
    expect(console.log).not.toHaveBeenCalled();
  });

  it('takes Pro from the account after a refund, but not after a declined one', async () => {
    linkPro('app_store', PURCHASE);
    expect(await send(payload('REFUND_DECLINED'))).toBe(204);
    expect(hasPro()).toBe(1);
    expect(await send(payload('REFUND'))).toBe(204);
    expect(hasPro()).toBe(0);
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  it('refuses what Apple has not signed', async () => {
    const [header, , signature] = payload('TEST').split('.');
    const changed = Buffer.from(JSON.stringify({ notificationType: 'REFUND', data: { ...APP, environment: 'Production' } })).toString('base64url');
    const forged = [payload('REFUND', { signer: stranger }), `${header}.${changed}.${signature}`, 'a.b.c', `e30.${changed}.sig`];
    for (const signedPayload of [...forged, undefined, '', 7, ['a'], 'a'.repeat(100_001)]) expect(await send(signedPayload)).toEqual(FORGED);
    expect(printed()).toEqual([]);
  });

  it('refuses what Apple has signed for another app, or without a signature check', async () => {
    expect(await send(payload('REFUND', { app: { bundleId: 'com.example' } }))).toEqual(NOT_FOR_US);
    expect(await send(payload('REFUND', { app: { appAppleId: 1 } }))).toEqual(NOT_FOR_US);
    expect(await send(payload('REFUND', { environment: 'Xcode' }))).toEqual(NOT_FOR_US);
    expect(printed()).toEqual([]);
  });

  it.each(['error', 'html', 'tryLater'])('asks Apple to send it again while its certificates can’t be checked (%s)', async (answer) => {
    apple.ocsp.answer = answer;
    expect(await send(payload('REFUND'))).toEqual(UNCHECKED);
    expect(console.error.mock.calls).toEqual([
      [expect.stringMatching(new RegExp(`error="${UNCHECKED[1]}" cause="?(RETRYABLE_)?VERIFICATION_FAILURE`))],
    ]);
    expect(await send(payload('REFUND', { signer: stranger }))).toEqual(FORGED);
    expect(console.log).not.toHaveBeenCalled();
    apple.ocsp.answer = 'good';
    expect(await send(payload('REFUND'))).toBe(204);
  });

  it('reads an old notification from the history after the certificate that signed it expired', async () => {
    const expired = await createAppStoreSigner({ leafUntil: '251231000000Z' });
    fs.readFileSync.mockImplementation((file, ...args) => (String(file).endsWith('AppleRootCA-G3.cer') ? expired.root : readFileSync(file, ...args)));
    const { readAppStoreNotification } = loadWithDb(':memory:').load('lib/appStoreNotification.js');
    // The certificate was valid then.
    const signedDate = Date.UTC(2025, 10, 1);
    const old = (signer) => payload('ONE_TIME_CHARGE', { signer, signedDate, transaction: { signedDate } });
    await expect(readAppStoreNotification(old(expired))).rejects.toThrow('Not signed by the App Store.');
    expect(await readAppStoreNotification(old(expired), { online: false })).toMatchObject({
      notificationType: 'ONE_TIME_CHARGE',
      transaction: { productId: 'acode_pro_new' },
    });
    await expect(readAppStoreNotification(old(stranger), { online: false })).rejects.toThrow('Not signed by the App Store.');
    await expired.close();
  });

  it('refuses a certificate that Apple has revoked', async () => {
    apple.ocsp.answer = 'revoked';
    expect(await send(payload('REFUND'))).toEqual(FORGED);
  });
});
