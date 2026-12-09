const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const vm = require('node:vm');
const Handlebars = require('handlebars');
const defaultOg = require('../../server/defaultOg.json');
const { createMetadataContext, localizeStructuredData } = require('../../server/lib/publicMetadata');
const { APP_STORE_URL, PLAY_STORE_URL, appStoreLink, playStoreLink } = require('../../shared/appLinks');

it('tags Google Play links with an encoded UTM referrer that Play Console reads', () => {
  const url = new URL(playStoreLink('home'));
  expect(url.href.startsWith(PLAY_STORE_URL)).toBe(true);
  expect(url.searchParams.get('id')).toBe('com.foxdebug.acodefree');
  const referrer = new URLSearchParams(url.searchParams.get('referrer'));
  expect(Object.fromEntries(referrer)).toEqual({ utm_source: 'acode.app', utm_medium: 'website', utm_campaign: 'home' });
});

it('tags App Store links with the provider token and campaign that App Store Connect reads', () => {
  const url = new URL(appStoreLink('home'));
  expect(`${url.origin}${url.pathname}`).toBe(APP_STORE_URL);
  expect(url.searchParams.get('pt')).toMatch(/^\d+$/);
  expect(url.searchParams.get('ct')).toBe('home');
  expect(url.searchParams.get('mt')).toBe('8');
});

it('uses the same tagged Play link in every landing page body as playStoreLink', () => {
  const dir = path.resolve(__dirname, '../../server/landing-pages');
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
    // Structured data keeps the plain listing URL, so only the rendered page fields are checked.
    const { pageSchema: _schema, ...page } = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    const links = JSON.stringify(page).match(/https:\/\/play\.google\.com\/[^'"\s\\]+/g) || [];
    for (const link of links) expect(link).toBe(playStoreLink(file.slice(0, -5)));
  }
});

it('tolerates a missing campaign in both link builders', () => {
  expect(() => appStoreLink()).not.toThrow();
  expect(new URL(appStoreLink(null)).searchParams.get('ct')).toBe('null');
});

it('tags each served landing page CTA with its own slug', () => {
  // Run the real landing route from server/main.js so its storeCampaign wiring is covered.
  const serverDir = path.resolve(__dirname, '../../server');
  const source = fs.readFileSync(path.join(serverDir, 'main.js'), 'utf8');
  const start = source.indexOf('  const LANDING_PAGE_PATHS');
  const end = source.indexOf('  // Plugins page', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const routes = new Map();
  vm.runInNewContext(source.slice(start, end), {
    require: createRequire(path.join(serverDir, 'main.js')),
    path,
    fs,
    __dirname: serverDir,
    app: { get: (route, handler) => routes.set(route.slice(1), handler) },
    createMetadataContext,
    localizeStructuredData,
    defaultOg,
    PUBLIC_ORIGIN: 'https://acode.app',
    safeSchema: (json) => json,
    renderLandingTemplate: Handlebars.compile(fs.readFileSync(path.join(serverDir, 'landing.hbs'), 'utf8')),
  });
  expect([...routes.keys()]).toEqual(require('../../shared/landingPages.json'));
  for (const [slug, handler] of routes) {
    let html = '';
    handler({}, { header() {}, status: () => ({ send() {} }), send: (body) => (html = body) });
    const ctas = [...html.matchAll(/<a href="([^"]+)" class="lan-cta-primary"/g)].map((match) => match[1]);
    expect(ctas).toHaveLength(2);
    for (const href of ctas) expect(href).toBe(slug.endsWith('-ios') ? appStoreLink(slug) : playStoreLink(slug));
  }
});
