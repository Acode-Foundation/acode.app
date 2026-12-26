// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import { TIER_ORDER } from '../../shared/sponsorTiers';
import * as website from '../../shared/sponsorWebsite';

const source = transformSync(fs.readFileSync('client/pages/sponsors/index.js', 'utf8'), {
  configFile: false,
  babelrc: false,
  presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
}).code;
const tiers = Object.fromEntries(TIER_ORDER.map((tier) => [tier, { label: tier[0].toUpperCase() + tier.slice(1), price: '1,000.00' }]));

async function render(sponsors) {
  const dependencies = {
    './style.scss': {},
    'lib/sponsors': { fetchSponsorMix: async () => sponsors.map((sponsor, id) => ({ id, name: `Sponsor ${id}`, expired: false, ...sponsor })) },
    'lib/sponsorTiers': { __esModule: true, default: async () => ({ tiers, symbol: '$' }), TIER_ORDER },
    '../../../shared/sponsorWebsite': website,
  };
  const module = { exports: {} };
  vm.runInNewContext(source, { module, exports: module.exports, tag, require: (name) => dependencies[name] });
  return module.exports.default();
}

const texts = (page, selector) => [...page.querySelectorAll(selector)].map((node) => node.textContent.trim());
const openTiers = (page) => [...page.querySelectorAll('.open-tiers a')].map((link) => link.getAttribute('href').split('tier=')[1]);

it('gives only tiers with an active sponsor a section and links to the others', async () => {
  const page = await render([{ tier: 'gold' }, { tier: 'crystal' }, { tier: 'crystal' }, { tier: 'titanium', expired: true }]);
  expect(texts(page, '.sponsor-group h2')).toEqual(['Gold', 'Crystal', 'Previous sponsors']);
  expect(openTiers(page)).toEqual(['titanium', 'platinum', 'silver', 'bronze']);
  expect(texts(page, '.open-tier-price')[0]).toBe('$1,000');
  expect(texts(page, '.is-previous p')).toEqual(['Titanium']);
});

it('shows no list of open tiers once every tier has a sponsor', async () => {
  const page = await render(TIER_ORDER.map((tier) => ({ tier })));
  expect(page.querySelector('.open-tiers')).toBeNull();
  expect(page.querySelector('.btn-become-sponsor')).not.toBeNull();
});

// Inviting, without pointing out that sponsors are missing.
it.each([
  [[], 0],
  [[{ tier: 'gold', expired: true }], 1],
])('has no empty sections without active sponsors', async (sponsors, groups) => {
  const page = await render(sponsors);
  expect(texts(page, '.page-head p')).toEqual(['Support Acode and see your name here.']);
  expect(page.textContent).not.toMatch(/\b(no|nobody|yet)\b/i);
  expect(page.querySelectorAll('.sponsor-group')).toHaveLength(groups);
  expect(openTiers(page)).toEqual(TIER_ORDER);
});

it('shows only what a tier includes, and never an unsafe link', async () => {
  const details = { website: 'https://www.example.com/', tagline: 'We build things' };
  const page = await render([
    { tier: 'platinum', ...details },
    { tier: 'silver', ...details },
    { tier: 'bronze', ...details },
    { tier: 'gold', website: 'javascript:alert(1)' },
  ]);
  const card = (tier) => page.querySelector(`.sponsor-card-${tier}`);
  expect(card('platinum').textContent).toContain('We build things');
  expect(card('platinum').querySelector('.sponsor-logo')).not.toBeNull();
  expect(card('platinum').querySelector('.sponsor-website').textContent).toBe('example.com');
  expect(card('silver').querySelector('a')).not.toBeNull();
  expect(card('silver').textContent).not.toContain('We build things');
  expect(card('bronze').querySelector('a, .sponsor-logo')).toBeNull();
  expect(card('gold').querySelector('a')).toBeNull();
});
