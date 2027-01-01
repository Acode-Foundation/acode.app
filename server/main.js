require('dotenv').config({ quiet: true });

const createLog = require('./lib/log');
// First, so that a crash while the rest is loaded is saved too.
createLog.start();
const log = createLog('server');

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');
const fileUpload = require('express-fileupload');
const Handlebars = require('handlebars');
const defaultOg = require('./defaultOg.json');
const { pluginRevision } = require('../shared/ogImage.json');
const faqPages = require('./routes/faqPages');
const { normalizeMetadataText, truncateMetadataText, createProfileMetadata, pluginReleaseToken } = require('../shared/metadataText');
const pluginStatsCors = require('./lib/pluginStatsCors');
const { isAccountRoute, isAdFreeRoute } = require('../shared/adPolicy');
const { getMetadata, getPluginsMetadata, FALLBACK_TITLE } = require('./routeMetadata');
const Plugin = require('./entities/plugin');
const User = require('./entities/user');
const { getLoggedInUser, getWebLoggedInUser } = require('./lib/helpers');
const { redirectPromotionHost } = require('./lib/promotionHost');
const { promotionRedirectLimiter, sponsorImageLimiter, ogImageLimiter, pluginIconLimiter, manifestLimiter } = require('./lib/rateLimits');
const { redirectSignedIn } = require('./lib/guestOnly');
const storeRedirect = require('./lib/storeRedirect');
const { traffic } = require('./lib/traffic');
const { resume: resumeRequest } = require('./lib/failedRequests');
const { TOPICS } = require('./lib/adminTopics');
const { createAdminLive } = require('./lib/adminLive');
const apis = require('./routes/apis');
const oauth = require('./apis/oauth');
const settingsSync = require('./apis/settingsSync');
const storeNotifications = require('./apis/storeNotifications');
const aiOAuthCallback = require('./lib/aiOAuthCallback');
const setAuth = require('./lib/gapis');
const migrationRunner = require('./lib/migrationRunner');
const { renderDefaultOgImage, renderPluginOgImage, renderPluginsOgImage } = require('./lib/ogImage');
const { createOgImageHandler } = require('./lib/ogImageResponse');
const { publicStats } = require('./lib/pluginBadge');
const { fileInDir } = require('./lib/pluginScanner');
const { sendSponsorImage } = require('./lib/sponsorImage');
const { sendPluginIcon } = require('./lib/pluginIcons');
const { sendPublicAsset, isHashed, homePosterSrcset } = require('./lib/publicAssets');
const emptyBody = require('./lib/emptyBody');
const errorHandler = require('./lib/errorHandler');
const { createShutdown } = require('./lib/shutdown');
const { stopAll: stopCrons } = require('./crons/schedule');
const {
  createMetadataContext,
  createPluginDescription,
  detailError,
  getPublicOrigin,
  localizeStructuredData,
  publicUrl,
} = require('./lib/publicMetadata');

const app = express();

const PORT = process.env.PORT || 3000;
/** `node server/main --check`: starts as a worker does, without serving or running jobs. A deploy asks this first. */
const CHECK = process.argv.includes('--check');
const shutdown = createShutdown();

const ALLOWED_ORIGINS = new Set(['https://localhost', 'https://acode.app', 'acode://localhost']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const LEGACY_NATIVE_CSRF_EXEMPT_PATHS = new Set(['/api/plugin/order', '/api/plugin/refund', '/api/sponsor', '/api/login']);
const PLUGIN_ICONS = path.resolve(__dirname, '../data/icons');
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const SCHEMAS_DIR = path.resolve(__dirname, './schemas');
const PLUGINS_OG_IMAGE_PATH = '/og/plugins.png';
const PUBLIC_ORIGIN = getPublicOrigin();
// Development builds can replace the poster while the server is running.
const builtHomePoster = process.env.NODE_ENV === 'development' ? null : homePosterSrcset(PUBLIC_DIR);

const renderIndexTemplate = compileTemplate('index.hbs');
const renderLandingTemplate = compileTemplate('landing.hbs');

function isSameOriginRequest(req) {
  const host = req.headers.host;
  if (!host) return false;

  const requestHost = host.toLowerCase();
  const origin = req.headers.origin;
  if (origin && hasMatchingHost(origin, requestHost)) return true;

  const referer = req.headers.referer;
  return Boolean(referer && hasMatchingHost(referer, requestHost));
}

function hasMatchingHost(value, requestHost) {
  try {
    return new URL(value).host.toLowerCase() === requestHost;
  } catch {
    return false;
  }
}

function isLegacyNativeRequest(req) {
  return LEGACY_NATIVE_CSRF_EXEMPT_PATHS.has(req.path) && isNativeWebViewOrigin(req.headers.origin) && isNativeWebViewOrigin(req.headers.referer);
}

function isNativeWebViewOrigin(value) {
  if (!value || value === 'null') return true;

  try {
    const { protocol, hostname } = new URL(value);
    return protocol === 'file:' || hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  } catch {
    return false;
  }
}

async function main() {
  app.set('trust proxy', 1);

  await setAuth();

  // First, so that it also counts redirects and refused requests.
  app.use(traffic.middleware);
  app.use(shutdown.middleware);

  app.use((_req, res, next) => {
    if (_req.method === 'OPTIONS' && /^\/api\/plugin-stats(?:\/|$)/i.test(_req.path)) {
      pluginStatsCors(_req, res, next);
      return;
    }
    const origin = _req.headers.origin;
    if (ALLOWED_ORIGINS.has(origin)) {
      res.header('Access-Control-Allow-Origin', origin);
      res.header('Access-Control-Allow-Credentials', 'true');
      res.header('Access-Control-Allow-Headers', 'Content-Type, x-auth-token, X-Requested-With, X-Build-Flavor, X-Purchase-Token');
      res.header('Access-Control-Max-Age', '7200');
      res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (_req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });

  app.get('/p/:id', promotionRedirectLimiter, require('./lib/promotionRedirect')());
  app.use(redirectPromotionHost);

  // Inject Link headers for AI crawler and sitemap discovery
  app.use((_req, res, next) => {
    res.setHeader(
      'Link',
      [`<${publicUrl('/llms.txt', PUBLIC_ORIGIN)}>; rel="llms.txt"`, `<${publicUrl('/sitemap.xml', PUBLIC_ORIGIN)}>; rel="sitemap"`].join(', '),
    );
    next();
  });

  // CSRF protection: require a custom header or same-origin on state-changing requests
  // Browsers won't send custom headers on cross-origin form submissions
  // Skip for webhooks (Razorpay sends raw JSON without custom headers)
  app.use((req, res, next) => {
    if (SAFE_METHODS.has(req.method)) {
      next();
      return;
    }
    // Provider callbacks authenticate themselves: Razorpay by signature, Apple by
    // browser-bound state and a nonce in the verified identity token.
    if (req.path === '/api/razorpay/webhook' || (req.method === 'POST' && req.path === '/oauth/apple/callback')) {
      next();
      return;
    }
    // Older native app builds do not send browser Origin/Referer or CSRF headers.
    if (isLegacyNativeRequest(req)) {
      next();
      return;
    }
    // Accept if custom header is present (triggers CORS preflight for cross-origin).
    // API keys travel in Authorization, which forms can't set and CORS here doesn't allow.
    if (req.headers['x-auth-token'] || req.headers['x-requested-with'] || /^Bearer\b/i.test(req.headers.authorization || '')) {
      next();
      return;
    }
    // Accept if Content-Type is application/json (requires CORS preflight). Only the type itself counts: a parameter such as
    // `text/plain; application/json` needs no preflight.
    const [contentType] = (req.headers['content-type'] || '').split(';');
    if (contentType.trim().toLowerCase() === 'application/json') {
      next();
      return;
    }
    // For form submissions (multipart/urlencoded), verify Origin/Referer is same-site
    if (isSameOriginRequest(req)) {
      next();
      return;
    }
    res.status(403).send({ error: 'Forbidden: CSRF validation failed' });
  });

  app.use(cookieParser());
  // Before the body parsers, because they check who sends something first, or have a much lower limit.
  app.use('/api/settings-sync', settingsSync);
  app.use('/api/store-notifications', storeNotifications);
  app.get(['/', '/index.html'], storeRedirect);
  app.get('/docs/run-python', (_req, res) => res.redirect(301, 'https://docs.acode.app/tutorials/python-language-server'));
  app.get(['/login', '/register'], redirectSignedIn);
  app.use(
    fileUpload({
      abortOnLimit: true,
      limits: {
        fileSize: 50 * 1024 * 1024, // 50 MB
      },
    }),
  );

  // Must come before express.json() to preserve raw body for Razorpay signature verification
  app.use('/api/razorpay/webhook', express.raw({ type: 'application/json' }));

  // Skip json parsing for webhook — raw parser already consumed the body
  app.use((req, res, next) => {
    if (req.path === '/api/razorpay/webhook') return next();
    express.json({ limit: '50mb' })(req, res, next);
  });

  app.use(emptyBody);
  app.use(resumeRequest);
  app.get('/ai/oauth/openrouter', aiOAuthCallback);

  app.get('/sitemap.xml', (_req, res) => {
    res.setHeader('Content-Type', 'application/xml');
    res.sendFile('sitemap.xml', { root: process.cwd() });
  });

  app.get('/robots.txt', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain');
    res.sendFile('robots.txt', { root: process.cwd() });
  });

  app.get('/llms.txt', (_req, res) => {
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.sendFile('llms.txt', { root: process.cwd() });
  });

  app.use('/og', ogImageLimiter);

  app.get(
    '/og/default.png',
    createOgImageHandler(
      async () => {
        const count = await Plugin.count([Plugin.STATUS, Plugin.STATUS_APPROVED]);
        return renderDefaultOgImage(count);
      },
      () => renderDefaultOgImage(null),
    ),
  );

  app.get(
    '/og/plugin/:id.png',
    createOgImageHandler(async (req) => {
      const plugin = await Plugin.getPublicOgData(req.params.id);
      if (!plugin) return null;
      const { version, downloads, rating } = publicStats(plugin);
      return renderPluginOgImage({
        id: plugin.id,
        name: plugin.name,
        author: plugin.author,
        iconPath: getPluginIconPath(plugin.id),
        version,
        downloads,
        rating,
        updatedAt: pluginReleaseToken(plugin),
      });
    }),
  );

  app.get(
    '/og/plugins.png',
    createOgImageHandler(
      async () => {
        const where = [Plugin.STATUS, Plugin.STATUS_APPROVED];
        const plugins = await Plugin.get([Plugin.ID], where, { limit: 24, orderBy: 'CAST(downloads AS INTEGER) DESC' });
        const iconPaths = plugins.map((plugin) => getPluginIconPath(plugin.id)).filter(Boolean);
        return renderPluginsOgImage({ iconPaths: iconPaths.slice(0, 11) });
      },
      () => renderPluginsOgImage(),
    ),
  );

  app.use('/api', apis);
  app.use('/api/*path', (_req, res) => {
    res.status(404).send({ error: 'Not found' });
  });

  app.use('/oauth', oauth);

  app.get('/.well-known/assetlinks.json', (_req, res) => {
    const links = [
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'com.foxdebug.acodefree',
          sha256_cert_fingerprints: ['12:66:9B:CA:68:91:87:C3:2A:49:ED:9B:5B:06:3A:06:0E:5B:67:75:34:50:4F:46:DC:DA:A0:AF:71:90:CB:93'],
        },
      },
    ];
    // Older paid releases claim the whole domain but cannot route HTTP(S) intents.
    if (process.env.ACODE_PAID_APP_LINKS_ENABLED === 'true') {
      links.push({
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'com.foxdebug.acode',
          sha256_cert_fingerprints: ['54:9A:96:D1:21:72:ED:D5:46:58:BF:4D:32:51:10:5F:5E:A6:6F:31:B0:4A:01:20:12:B3:5C:8A:85:AE:B5:65'],
        },
      });
    }
    res.send(links);
  });

  app.get('/.well-known/apple-developer-merchantid-domain-association', (_req, res) => {
    res.send(
      '7b2276657273696f6e223a312c227073704964223a2231454442463046444246354641323036354532393937394332374437434337433935333431423445303635424438443838333136353830323230303941353732222c22637265617465644f6e223a313734393634363735323534317d',
    );
  });

  app.get('/schema/:type/v:version.json', (req, res) => {
    const { type, version } = req.params;
    if (!['plugin'].includes(type)) {
      res.status(404).send({ error: 'Schema not found' });
      return;
    }
    const file = resolveFileIn(SCHEMAS_DIR, `${type}.v${version}.json`);
    if (file) {
      res.header('Content-Type', 'application/schema+json');
      const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
      res.send(schema);
      return;
    }
    res.status(404).send({ error: 'Schema not found' });
  });

  app.get('/res/:filename', (req, res, next) => {
    if (!/\.(png|jpg|jpeg|ico|svg|webp)$/.test(req.params.filename)) {
      res.status(404).send({ error: 'File not found' });
      return;
    }
    const file = resolveFileIn(PUBLIC_DIR, req.params.filename);
    if (file) {
      sendPublicAsset(req, res, file, next);
      return;
    }
    res.status(404).send({ error: 'File not found' });
  });

  app.get('/sponsor/image/:filename', sponsorImageLimiter, sendSponsorImage());

  app.get('/manifest.json', manifestLimiter, (_req, res) => {
    res.sendFile('manifest.json', { root: __dirname });
  });

  app.get('/:filename', (req, res, next) => {
    if (['app-ads.txt', 'ads.txt'].includes(req.params.filename)) {
      res.sendFile(path.resolve(__dirname, '../data/ads.txt'));
      return;
    }

    const file = resolveFileIn(PUBLIC_DIR, req.params.filename);
    if (file) {
      sendPublicAsset(req, res, file, next);
      return;
    }
    if (isHashed(req.params.filename)) {
      // Of a build that is gone. The HTML of the site must not be kept under this name by a cache.
      res.status(404).set('Cache-Control', 'no-store').send({ error: 'File not found' });
      return;
    }
    next();
  });

  app.get('/plugin-icon/:id', pluginIconLimiter, (req, res) => {
    const file = getPluginIconPath(req.params.id);
    if (file) return sendPluginIcon(req, res, file);
    res.status(404).send({ error: 'Plugin not found' });
  });

  app.get(['/plugin/:id', '/plugin/:id/:section'], async (req, res, next) => {
    function missingPlugin() {
      return res
        .status(404)
        .set('Cache-Control', 'private, no-store')
        .send(
          renderIndexTemplate({
            ...createMetadataContext(defaultOg, { canonicalPath: req.path, origin: PUBLIC_ORIGIN }),
            ...detailError('Plugin not found', '/plugins', 'All plugins'),
            adsDisabled: true,
          }),
        );
    }
    try {
      const [plugin] = await Plugin.get([Plugin.ID, req.params.id]);
      if (!plugin) return missingPlugin();
      const approved = plugin.status === Plugin.STATUS_APPROVED;
      if (!approved) {
        res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' });
        const user = await getLoggedInUser(req);
        const ownerPreview = user && user.id === plugin.user_id && plugin.status !== Plugin.STATUS_DELETED;
        if (!ownerPreview && !user?.isAdmin) return missingPlugin();
      }

      const canonicalPath = `/plugin/${plugin.id}`;
      const iconPath = `/plugin-icon/${encodeURIComponent(plugin.id)}`;
      const pageDesc = createPluginDescription(plugin.description, `${plugin.name} is a plugin for Acode.`);
      const imagePath = approved
        ? `/og/plugin/${encodeURIComponent(plugin.id)}.png?v=${encodeURIComponent(pluginReleaseToken(plugin))}&r=${pluginRevision}`
        : defaultOg.image_path;

      res.header('Content-Type', 'text/html;charset=utf-8');
      res.send(
        renderIndexTemplate({
          ...createMetadataContext(defaultOg, { canonicalPath, imagePath, origin: PUBLIC_ORIGIN }),
          title: `${plugin.name} - Acode Plugin`,
          preload_image: approved ? iconPath : undefined,
          description: pageDesc,
          image_alt: `${plugin.name} plugin for Acode`,
          site_name: 'Acode',
          robots: approved ? 'index, follow' : 'noindex, follow',
          detail: approved && {
            icon: iconPath,
            heading: plugin.name,
            text: truncateMetadataText(normalizeMetadataText(plugin.description), 2400) || pageDesc,
            author: plugin.author,
            version: plugin.version,
            parentPath: '/plugins',
            parentLabel: 'All plugins',
          },
          pageSchema: safeSchema(
            JSON.stringify({
              '@context': 'https://schema.org',
              '@type': 'SoftwareApplication',
              name: plugin.name,
              applicationCategory: 'DeveloperApplication',
              operatingSystem: 'Android',
              description: pageDesc,
              url: publicUrl(canonicalPath, PUBLIC_ORIGIN),
            }),
          ),
          orgSchema: null,
        }),
      );
    } catch (error) {
      next(error);
    }
  });

  // Landing pages — fully server-rendered for SEO
  const LANDING_PAGE_PATHS = require('../shared/landingPages.json');

  for (const landingPath of LANDING_PAGE_PATHS) {
    app.get(`/${landingPath}`, (_req, res) => {
      const pageFile = path.resolve(__dirname, `./landing-pages/${landingPath}.json`);
      if (!fs.existsSync(pageFile)) {
        res.status(404).send({ error: 'Page not found' });
        return;
      }
      const pageData = JSON.parse(fs.readFileSync(pageFile, 'utf8'));
      const canonicalPath = `/${landingPath}`;

      res.header('Content-Type', 'text/html;charset=utf-8');
      res.send(
        renderLandingTemplate({
          ...createMetadataContext(defaultOg, { canonicalPath, origin: PUBLIC_ORIGIN, storeCampaign: landingPath }),
          ...pageData,
          pageSchema: pageData.pageSchema ? safeSchema(localizeStructuredData(pageData.pageSchema, PUBLIC_ORIGIN)) : null,
        }),
      );
    });
  }

  // Plugins page — dynamic count from DB
  app.get('/plugins', async (_req, res) => {
    const pluginsMeta = await getPluginsMetadata();
    const metadata = getMetadata('/plugins');

    res.header('Content-Type', 'text/html;charset=utf-8');
    res.send(
      renderIndexTemplate({
        ...createMetadataContext(defaultOg, { canonicalPath: '/plugins', imagePath: PLUGINS_OG_IMAGE_PATH, origin: PUBLIC_ORIGIN }),
        title: pluginsMeta.title,
        description: pluginsMeta.description,
        image_alt: pluginsMeta.title,
        robots: 'index, follow',
        pageSchema: metadata?.schema ? safeSchema(JSON.stringify(metadata.schema)) : null,
        orgSchema: null,
      }),
    );
  });

  app.use(
    '/faqs',
    faqPages((canonicalPath, page, schema) =>
      renderIndexTemplate({
        ...createMetadataContext(defaultOg, { canonicalPath, origin: PUBLIC_ORIGIN }),
        ...getMetadata('/faqs'),
        robots: 'index, follow',
        ...page,
        adsDisabled: isAdFreeRoute(canonicalPath),
        pageSchema: schema ? safeSchema(JSON.stringify(schema)) : null,
      }),
    ),
  );

  app.get('/profile/:userId', async (req, res, next) => {
    if (!/^\d+$/.test(req.params.userId)) {
      next();
      return;
    }

    const [user] = await User.get([User.ID, User.NAME, User.ROLE], [User.ID, req.params.userId]);
    if (!user) {
      next();
      return;
    }

    const profileMeta = createProfileMetadata(user);
    res.header('Content-Type', 'text/html;charset=utf-8');
    res.send(
      renderIndexTemplate({
        ...createMetadataContext(defaultOg, { canonicalPath: `/profile/${user.id}`, origin: PUBLIC_ORIGIN }),
        title: profileMeta.title,
        description: profileMeta.description,
        image_alt: profileMeta.title,
        robots: profileMeta.robots,
        pageSchema: null,
        orgSchema: null,
      }),
    );
  });

  app.get('*path', (req, res) => {
    // Account pages that must stay out of search results, even when linked from elsewhere.
    const robots = isAccountRoute(req.path) ? 'noindex, follow' : 'index, follow';
    const metadata = getMetadata(req.path, PUBLIC_ORIGIN);
    const context = metadata
      ? {
          ...createMetadataContext(defaultOg, { canonicalPath: req.path, origin: PUBLIC_ORIGIN }),
          title: metadata.title,
          description: metadata.description,
          image_alt: metadata.iconAlt || metadata.title || defaultOg.image_alt,
          robots,
          pageSchema: metadata.schema ? safeSchema(JSON.stringify(metadata.schema)) : null,
          orgSchema: metadata.orgSchema ? JSON.stringify(metadata.orgSchema) : null,
        }
      : {
          ...createMetadataContext(defaultOg, { canonicalPath: req.path, origin: PUBLIC_ORIGIN }),
          title: FALLBACK_TITLE,
          robots,
          orgSchema: null,
          pageSchema: null,
        };

    res.header('Content-Type', 'text/html;charset=utf-8');
    const isHomeRoute = ['/', '/index.html'].includes(req.path);
    res.send(
      renderIndexTemplate({
        ...context,
        adsDisabled: isAdFreeRoute(req.path),
        appStoreBanner: isHomeRoute,
        homePoster: isHomeRoute && (builtHomePoster ?? homePosterSrcset(PUBLIC_DIR)),
      }),
    );
  });

  app.use(errorHandler);
}

async function start() {
  try {
    require('./lib/promotions').trackingOrigin();
  } catch (error) {
    log.error('Promotions unavailable, PROMOTION_TRACKING_ORIGIN must be set', { error });
  }
  // Before the migrations, which must not change a table in the middle of that run.
  if (CHECK) await waitForEarningsRun();
  await migrationRunner.run();
  if (CHECK) return check();
  // Settle plugin updates interrupted by a previous shutdown before serving requests. Other cluster workers may be
  // publishing meanwhile; their plugins are left alone.
  const pluginApi = require('./apis/plugin');
  await pluginApi.reconcilePublishingScans().catch((error) => log.error('Interrupted plugin updates not settled', { error }));
  await pluginApi.sweepStagedFiles().catch((error) => log.error('Leftover plugin uploads not removed', { error }));
  require('./crons');
  await main();
  traffic.start();
  const adminLive = createAdminLive({ topics: TOPICS, authenticate: getWebLoggedInUser });
  const server = http.createServer({ shouldUpgradeCallback: adminLive.shouldUpgrade }, app);
  server.on('upgrade', adminLive.handleUpgrade);
  // A deploy replaces the workers one by one, and each ends what it has begun (scripts/deploy.sh).
  shutdown.watch(server, [adminLive.close, stopCrons]);
  server.listen(PORT, () => {
    log.info('Worker started', { pid: process.pid, port: PORT, node: process.version });
    // pm2 ends the worker of the version before only now (`wait_ready` in ecosystem.config.cjs).
    process.send?.('ready');
  });
}

/**
 * The gate of a deploy: pm2 replaces the running workers even if the new ones can't start, so everything a worker loads
 * at its start is loaded here first. The migrations have run by now, as they would in the first new worker.
 */
async function check() {
  // Loads the jobs without starting any.
  await stopCrons();
  require('./crons');
  await main();
  log.info('Start checked', { node: process.version });
  process.exit(0);
}

/**
 * A deploy would end the monthly earnings run, which takes minutes and is not repeated. So it waits for one that is
 * going, and also for one that is about to start: a worker that is not replaced yet would claim it and be stopped.
 */
async function waitForEarningsRun() {
  const updateEarnings = require('./lib/updateEarnings');
  const wait = require('./lib/earningsRunWait').waitForEarningsRun;
  const free = await wait({
    isRunning: () => updateEarnings.isRunning(),
    onWait: () => log.info('Waiting for the monthly earnings run before the start is checked'),
  });
  if (free) return;
  log.error('Start not checked, the monthly earnings run is still going');
  process.exit(1);
}

/**
 * Escape JSON-LD string for safe embedding inside a <script> tag.
 * Prevents </script> and similar sequences in schema text from
 * prematurely terminating the JSON-LD script tag.
 */
function safeSchema(jsonString) {
  if (!jsonString) return null;
  return jsonString.replace(/<\//g, '<\\/');
}

function compileTemplate(filename) {
  const templatePath = path.resolve(__dirname, filename);
  return Handlebars.compile(fs.readFileSync(templatePath, 'utf8'));
}

function getPluginIconPath(id) {
  return resolveFileIn(PLUGIN_ICONS, `${id}.png`);
}

/**
 * Resolve a request-supplied file name to an existing file directly inside `dir`.
 * Route params arrive URL-decoded, so `..%2F` would otherwise escape the directory.
 * @param {string} dir
 * @param {string} name
 * @returns {string | null}
 */
function resolveFileIn(dir, name) {
  try {
    const file = fileInDir(dir, name);
    return fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

start();
