const fs = require('node:fs');
const path = require('node:path');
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
    const links = fs.readFileSync(path.join(dir, file), 'utf8').match(/https:\/\/play\.google\.com\/[^'"\s]+/g) || [];
    for (const link of links) expect(link).toBe(playStoreLink(file.slice(0, -5)));
  }
});
