// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import Ref from 'html-tag-js/ref';
import * as website from '../../shared/sponsorWebsite';

const source = transformSync(fs.readFileSync('client/pages/becomeSponsor/index.js', 'utf8'), {
  configFile: false,
  babelrc: false,
  presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
}).code;
const names = ['crystal', 'bronze', 'silver', 'gold', 'platinum', 'titanium'];
const tiers = Object.fromEntries(names.map((name, index) => [name, { label: name[0].toUpperCase() + name.slice(1), price: `${index + 1},000.00` }]));

const alert = vi.fn();
const checkout = vi.fn(async () => {});
const saveDraft = vi.fn();
let scrolled;

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/become-sponsor');
  scrolled = vi.fn();
  Element.prototype.scrollIntoView = scrolled;
});

async function render({ tier, draft = {}, user = null } = {}) {
  const Input = ({ name, value }) => {
    const input = document.createElement('input');
    input.name = name;
    input.value = value;
    return input;
  };
  const dependencies = {
    './style.scss': {},
    'components/currencySelector': () => document.createElement('span'),
    'components/dialogs/alert': alert,
    'components/input': Input,
    'components/razorpayCheckout': { initiateSponsorCheckout: checkout },
    'html-tag-js/ref': Ref,
    'lib/helpers': { getLoggedInUser: async () => user, withRedirect: (path, to) => `${path}?redirect=${encodeURIComponent(to)}` },
    'lib/sponsorDraft': {
      clearDraft: vi.fn(),
      readDraft: () => draft,
      readDraftLogo: async () => null,
      removeDraftLogo: vi.fn(),
      saveDraft,
      saveDraftLogo: vi.fn(),
    },
    'lib/sponsorTiers': { __esModule: true, default: async () => ({ tiers, symbol: '$', currency: 'USD' }) },
    '../../../shared/sponsorWebsite': website,
  };
  const module = { exports: {} };
  vm.runInNewContext(source, { module, exports: module.exports, tag, window, document, URL, console, require: (name) => dependencies[name] });
  const page = await module.exports.default({ tier });
  document.body.replaceChildren(page);
  return page;
}

const shown = (page) => [...page.querySelectorAll('[data-field]')].filter((field) => !field.hidden).map((field) => field.dataset.field);
const button = (page) => page.querySelector('.btn-pay');
const choose = (page, tier) => page.querySelector(`[name=tier][value=${tier}]`).click();
const submit = async (page) => {
  page.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() => expect(button(page).disabled).toBe(false));
};

it('opens at the top with the tier of the link, and the form in place', async () => {
  const page = await render({ tier: 'titanium', draft: { tier: 'gold' } });
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(page.querySelector('[name=tier]:checked').value).toBe('titanium');
  expect(button(page).textContent.trim()).toBe('Pay $6,000');
  expect(scrolled).not.toHaveBeenCalled();
});

it.each([
  [{ draft: { tier: 'gold' } }, 'gold'],
  [{ tier: 'toString', draft: { tier: 'none' } }, 'silver'],
  [{}, 'silver'],
])('falls back to the draft and then to a default tier', async (options, tier) => {
  const page = await render(options);
  expect(page.querySelector('[name=tier]:checked').value).toBe(tier);
});

it('asks only for what the chosen tier shows, and remembers the tier', async () => {
  const page = await render({ tier: 'titanium' });
  expect(shown(page)).toEqual(['website', 'tagline', 'logo']);
  choose(page, 'gold');
  expect(shown(page)).toEqual(['website', 'logo']);
  choose(page, 'crystal');
  expect(shown(page)).toEqual([]);
  expect(page.querySelectorAll('.support li')).toHaveLength(1);
  expect(button(page).textContent).toContain('$1,000');
  expect(saveDraft).toHaveBeenLastCalledWith({ tier: 'crystal' });
  expect(window.location.search).toBe('?tier=crystal');
  expect(page.querySelector('.form-note a').getAttribute('href')).toContain(encodeURIComponent('?tier=crystal'));
});

it('sends what is shown, and nothing typed for another tier', async () => {
  const draft = { name: ' Ada ', email: 'ada@example.com', website: 'example.com', tagline: 'We build things' };
  const page = await render({ tier: 'platinum', draft });
  await submit(page);
  const base = { name: 'Ada', email: 'ada@example.com' };
  expect(checkout.mock.lastCall[0]).toEqual({ ...base, tier: 'platinum', website: 'https://example.com/', tagline: 'We build things' });
  choose(page, 'bronze');
  await submit(page);
  expect(checkout.mock.lastCall[0]).toEqual({ ...base, tier: 'bronze' });
});

it('refuses a website that is none, without starting a payment', async () => {
  const page = await render({ tier: 'gold', draft: { name: 'Ada', email: 'ada@example.com', website: 'not a site' } });
  await submit(page);
  expect(alert).toHaveBeenCalled();
  expect(checkout).not.toHaveBeenCalled();
});

it('offers the login only to guests', async () => {
  expect((await render()).querySelector('.form-note a')).not.toBeNull();
  expect((await render({ user: { name: 'Ada', email: 'ada@example.com' } })).querySelector('.form-note a')).toBeNull();
});
