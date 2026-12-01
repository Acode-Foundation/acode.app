// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import Database from 'better-sqlite3';
import tag from 'html-tag-js';
import createRefreshButton from '../../client/components/refreshButton';
import * as formatNumber from '../../client/lib/formatNumber';

const { code } = transformSync(fs.readFileSync('client/pages/admin/earningsHolds.js', 'utf8'), {
  configFile: false,
  babelrc: false,
  presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
});
const snapshot = [
  { key: 'earnings-hold:7:2026:9:GOOGLE_PURCHASE_REVIEW_REQUIRED', value: '{"code":"GOOGLE_PURCHASE_REVIEW_REQUIRED","revision":"r1"}' },
];
const hold = {
  userId: 7,
  year: 2026,
  month: 9,
  codes: ['GOOGLE_PURCHASE_REVIEW_REQUIRED'],
  snapshot,
  user: { name: 'Example Developer', email: 'dev@example.com' },
  saved: [{ amount: 1234.5, payout: { id: 55, status: 'paid' } }],
  unpaidBalance: 4000,
  hasDownloads: true,
};
const unpaidRow = (amount) => ({ amount, payout: null });
let lifecycle;
let alert;
let confirm;
let listing;
let cleared;
let recalculated;

beforeEach(() => {
  lifecycle = new AbortController();
  alert = vi.fn();
  confirm = vi.fn().mockResolvedValue(true);
  listing = { holds: [hold], invalidMarkers: [] };
  cleared = { ok: true, status: 200, json: async () => ({ success: true, clearedCodes: hold.codes }) };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      if (init?.method === 'DELETE') return cleared;
      if (init?.method === 'POST') return recalculated;
      const current = listing;
      return { ok: true, status: 200, json: async () => current };
    }),
  );
});

afterEach(() => {
  lifecycle.abort();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function mount() {
  const dependencies = {
    './earningsHolds.scss': {},
    'components/dialogs/alert': alert,
    'components/dialogs/confirm': confirm,
    'components/refreshButton': createRefreshButton,
    'lib/formatNumber': formatNumber,
  };
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    tag,
    AbortController,
    Intl,
    Date,
    fetch: (...args) => fetch(...args),
    navigator: { clipboard: { writeText: (...args) => navigator.clipboard.writeText(...args) } },
    getSelection: () => window.getSelection(),
    setTimeout,
    clearTimeout,
    require: (name) => {
      if (!(name in dependencies)) throw new Error(`Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  });
  const root = module.exports.default({ signal: lifecycle.signal });
  document.body.replaceChildren(root);
  await vi.waitFor(() => expect(root.querySelector('.holds-summary').textContent).not.toBe(''));
  return root;
}

const deletes = () => fetch.mock.calls.filter(([, init]) => init?.method === 'DELETE');

it('shows who is held, why, and what clearing would release', async () => {
  const root = await mount();
  expect(root.querySelector('.hold-user a').getAttribute('href')).toBe('/profile/7');
  const text = root.querySelector('.hold').textContent;
  for (const part of [
    'Example Developer',
    'dev@example.com',
    'October 2026',
    'may be paid twice',
    '1,234.50',
    'Already paid (payout #55)',
    '4,000',
  ]) {
    expect(text).toContain(part);
  }
  expect(root.querySelector('.hold-warning')).toBeNull();
});

it('shows the orders that raised a Google purchase review, or where to find them', async () => {
  listing = {
    holds: [
      {
        ...hold,
        orders: [
          {
            id: 41,
            orderId: 'GPA.1234-5678',
            pluginId: 'example.plugin',
            pluginName: 'Example Plugin',
            createdAt: '2025-08-14 10:32:05',
            amount: 199,
            currency: 'INR',
            code: hold.codes[0],
          },
        ],
      },
      {
        ...hold,
        userId: 8,
        paidPlugins: [
          { id: 'a.plugin', name: 'A Plugin', price: 299 },
          { id: 'b.plugin', name: 'B Plugin', price: 99 },
        ],
      },
      { ...hold, userId: 9, orders: [{ id: 42, orderId: null, pluginId: 'deleted.plugin', pluginName: null, createdAt: null, code: hold.codes[0] }] },
    ],
    invalidMarkers: [],
  };
  const root = await mount();
  const [recorded, legacy, deleted] = root.querySelectorAll('.hold');
  const parts = [...recorded.querySelectorAll('.hold-orders li > *')].map((node) => node.textContent.trim());
  expect(parts).toEqual(['Order #41', 'GPA.1234-5678', 'Example Plugin', 'Placed 2025-08-14 10:32 UTC', '₹199.00']);
  expect(recorded.querySelector('.stake-risk dd').textContent).toBe('₹199.00');
  expect(legacy.querySelector('.hold-orders')).toBeNull();
  const deletedParts = [...deleted.querySelectorAll('.hold-orders li > *')].map((node) => node.textContent.trim());
  expect(deletedParts).toEqual(['Order #42', 'deleted.plugin', 'Original date unknown']);
  expect(legacy.querySelector('.log-search code').textContent).toBe('requires earnings review for user 8, 2026-10');
  expect(legacy.querySelector('h4').textContent).toBe('Find the order');
  expect(legacy.querySelector('.hold-orders-missing').textContent).toContain('The order ID is unknown');
  expect(recorded.querySelector('h4').textContent).toBe('Order to check');
  expect(recorded.querySelector('.log-search')).toBeNull();
  expect(legacy.querySelector('.stake-risk dd').textContent).toBe('₹99.00 to ₹299.00');
  expect(legacy.querySelector('.stake-risk .stake-note').textContent).toContain('A Plugin (₹299.00)');
  expect(deleted.querySelector('.stake-risk dd').textContent).toBe('Unknown');
});

it('shows an order matched by time as likely, with the log search to confirm it', async () => {
  const sale = { id: 6477, orderId: 'GPA.3381', pluginId: 'acode.ssh.client', pluginName: 'SSH & SFTP Client', createdAt: null, matched: true };
  listing = {
    holds: [
      {
        ...hold,
        year: 2025,
        month: 7,
        orders: [{ ...sale, completedAt: '2026-11-27 19:30:02', state: 'purchased', amount: 39, currency: 'INR', code: hold.codes[0] }],
      },
      {
        ...hold,
        year: 2025,
        month: 7,
        orders: [
          { ...sale, code: hold.codes[0] },
          { ...sale, id: 6478, code: hold.codes[0] },
        ],
      },
    ],
    invalidMarkers: [],
  };
  const root = await mount();
  const [one, two] = root.querySelectorAll('.hold');
  expect(one.querySelector('h4').textContent).toBe('Likely order to check');
  const parts = [...one.querySelectorAll('.hold-orders li > *')].map((node) => node.textContent.trim());
  expect(parts).toEqual(['Order #6477', 'GPA.3381', 'SSH & SFTP Client', 'Likely placed in August 2025', 'Completed 2026-11-27 19:30 UTC', '₹39.00']);
  expect(one.querySelector('.hold-orders-missing').textContent).toContain('this order was found by time around when the hold was placed');
  expect(one.querySelector('.log-search code').textContent).toBe('requires earnings review for user 7, 2025-8');
  expect(one.querySelector('.stake-risk dd').textContent).toBe('₹39.00');
  expect(one.querySelector('.stake-risk .stake-note').textContent).toContain('Likely match: confirm the order ID');
  expect(one.querySelector('.likely-warning').textContent).toContain('likely time match, not a confirmed order');
  expect(one.querySelector('.likely-warning').textContent).toContain('before changing earnings');
  expect(two.querySelector('h4').textContent).toBe('Likely orders to check');
  expect(two.querySelector('.hold-orders-missing').textContent).toContain('these orders were found by time around when the hold was placed');
  expect(two.querySelector('.likely-warning').textContent).toContain('These orders are likely time matches');
});

it('totals each blocked developer once and never shows a missing balance as zero', async () => {
  listing = {
    holds: [hold, { ...hold, month: 8 }, { ...hold, userId: 8, unpaidBalance: 500.25 }],
    invalidMarkers: [],
  };
  let root = await mount();
  expect(root.querySelector('.holds-summary').textContent).toBe(
    '2 developers will not be paid until their holds are cleared: ₹4,500.25 of unpaid earnings is blocked (3 held months).',
  );
  listing = { holds: [hold, { ...hold, userId: 8, unpaidBalance: undefined }], invalidMarkers: [] };
  root = await mount();
  expect(root.querySelector('.holds-summary').textContent).toContain('at least ₹4,000.00');
  expect(root.querySelector('.stake-blocked dd').textContent).toBe('₹4,000.00');
  expect(root.querySelectorAll('.hold')[1].querySelector('.stake-blocked dd').textContent).toBe('Unknown');
  listing = { holds: [{ ...hold, unpaidBalance: 'abc' }], invalidMarkers: [] };
  root = await mount();
  expect(root.querySelector('.holds-summary').textContent).toContain('an unknown amount');
});

it('names the month a completed order now counts in, and does not treat a zero amount as a price', async () => {
  const order = { id: 41, orderId: 'GPA.1', pluginId: 'p', pluginName: 'P', createdAt: '2025-08-14 10:32:05', code: hold.codes[0] };
  listing = {
    holds: [
      { ...hold, orders: [{ ...order, amount: 4.99, currency: 'USD', completedAt: '2026-11-03 08:00:00' }] },
      { ...hold, userId: 8, orders: [{ ...order, amount: 0, currency: 'INR', completedAt: null, state: 'pending' }] },
      {
        ...hold,
        userId: 9,
        orders: [
          { ...order, amount: 99, currency: 'INR' },
          { ...order, id: 43, amount: null },
          { ...order, id: 44, amount: 50, currency: 'inr', state: 'pending' },
          { ...order, id: 45, amount: 5, currency: 'USD' },
        ],
      },
      { ...hold, userId: 10, orders: [{ ...order, state: 'canceled' }] },
      { ...hold, userId: 11, orders: [{ ...order, completedAt: '2026-10-20 08:00:00' }] },
      { ...hold, userId: 12, orders: [{ ...order, state: 'unknown' }] },
    ],
    invalidMarkers: [],
  };
  const root = await mount();
  const [usd, unpriced, partly, canceled, sameMonth, unknown] = root.querySelectorAll('.hold');
  expect(usd.querySelector('.stake-risk dd').textContent).toBe('$4.99');
  expect(usd.querySelector('.google-review').textContent).toContain('It completed later and now counts in November 2026');
  expect(usd.querySelector('.hold-steps').textContent).toContain('Once their November 2026 earnings are saved, subtract');
  expect(usd.querySelector('.hold-steps').textContent).toContain('Clear the hold only after that correction is saved');
  expect(usd.querySelector('.stake-risk .stake-note').textContent).toContain("Google's payout after its fee");
  expect(usd.querySelector('.hold-orders').textContent).toContain('Completed 2026-11-03 08:00 UTC');
  expect(unpriced.querySelector('.stake-risk dd').textContent).toBe('Unknown');
  expect(unpriced.querySelector('.stake-risk .stake-note').textContent).toContain('No amount is recorded');
  expect(unpriced.querySelector('.hold-orders').textContent).not.toContain('₹0.00');
  expect(unpriced.querySelector('.google-review').textContent).toContain('It is still pending.');
  expect(partly.querySelector('.stake-risk dd').textContent).toBe('₹149.00 + $5.00');
  expect(partly.querySelector('.stake-risk .stake-note').textContent).toContain('3 of 4 orders');
  expect(partly.querySelector('.google-review').textContent).toContain('4 Google Play sales from October 2026 were');
  expect(partly.querySelector('h4').textContent).toBe('Orders to check');
  expect(canceled.querySelector('.google-review').textContent).toContain('later canceled or refunded');
  expect(canceled.querySelector('.hold-steps').textContent).not.toContain('may be paid again');
  expect(canceled.querySelector('.hold-steps').textContent).toContain('only if the refund was not deducted already');
  expect(canceled.querySelector('.order-state').textContent).toBe('Canceled or refunded');
  expect(canceled.querySelector('.hold-steps li:last-child').textContent.trim()).toBe('Clear the hold.');
  expect(unpriced.querySelector('.hold-steps').textContent).toContain('Clear the hold only after that correction is saved');
  expect(unpriced.querySelector('.hold-steps').textContent).toContain('will be counted again on completion');
  expect(partly.querySelector('.google-review').textContent).toContain('different situations');
  expect(sameMonth.querySelector('.google-review').textContent).toContain('completed within October 2026');
  expect(sameMonth.querySelector('.hold-steps').textContent).toContain('their unpaid earnings');
  expect(unknown.querySelector('.google-review').textContent).toContain('When it completed is not recorded');
  expect(unknown.querySelector('.order-state').textContent).toBe('State unknown');
});

it('gives orders in different situations one rule each, and plural text for several orders in one', async () => {
  const order = { orderId: 'GPA.1', pluginId: 'p', createdAt: '2025-08-14 10:32:05', code: hold.codes[0], state: 'purchased' };
  const later = { ...order, id: 1, completedAt: '2026-11-03 08:00:00' };
  const same = { ...order, id: 2, completedAt: '2026-10-20 08:00:00' };
  listing = {
    holds: [
      { ...hold, orders: [later, same] },
      { ...hold, userId: 8, orders: [same, { ...order, id: 3, state: 'canceled' }, { ...order, id: 4, state: 'missing' }] },
      { ...hold, userId: 9, orders: [later, { ...later, id: 5 }] },
      {
        ...hold,
        userId: 10,
        orders: [
          { ...order, id: 6 },
          { ...order, id: 7, state: 'unknown' },
        ],
      },
      { ...hold, userId: 11, orders: [{ ...order, id: 8, state: 'pending' }] },
    ],
    invalidMarkers: [],
  };
  const root = await mount();
  const [laterSame, sameCanceled, twoLater, twoOther, pending] = [...root.querySelectorAll('.hold')].map((card) => ({
    intro: card.querySelector('.google-review > span').textContent,
    steps: card.querySelector('.hold-steps').textContent,
    labels: [...card.querySelectorAll('.order-state')].map((node) => node.textContent),
  }));
  expect(laterSame.intro).toContain('different situations');
  expect(laterSame.steps).toContain('An order that completed in a later month will be paid again');
  expect(laterSame.steps).toContain('An order that completed within October 2026 was counted twice: subtract');
  expect(laterSame.steps).not.toContain('A pending order');
  expect(root.querySelectorAll('.hold')[0].querySelectorAll('.hold-rules > li')).toHaveLength(2);
  expect(root.querySelectorAll('.hold')[1].querySelectorAll('.hold-rules > li')).toHaveLength(3);
  expect(root.querySelectorAll('.hold')[2].querySelector('.hold-rules')).toBeNull();
  expect(sameCanceled.steps).toContain('counted twice');
  expect(sameCanceled.steps).toContain('only if the refund was not deducted already');
  expect(sameCanceled.steps).toContain('An order whose completion is not recorded');
  expect(sameCanceled.steps).not.toContain('completed in a later month');
  expect(sameCanceled.labels).toEqual(['Canceled or refunded', 'Order record missing']);
  expect(twoLater.intro).toContain('2 Google Play sales from October 2026 were still pending');
  expect(twoLater.intro).toContain('They completed later and now count in November 2026');
  expect(twoLater.steps).toContain('they were paid in October 2026 and will be paid again');
  expect(twoOther.intro).toContain('When they completed is not recorded');
  expect(twoOther.labels).toEqual(['State unknown']);
  expect(pending.labels).toEqual(['Still pending']);
});

it('announces a successful copy in the status element only', async () => {
  const writeText = vi.fn().mockResolvedValue();
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const root = await mount();
  root.querySelector('.copy-log').click();
  await vi.waitFor(() => expect(root.querySelector('.copy-status').textContent).toBe('Copied'));
  expect(writeText).toHaveBeenCalledWith('requires earnings review for user 7, 2026-10');
  expect(root.querySelector('.copy-status').getAttribute('role')).toBe('status');
  expect(root.querySelector('.log-search').getAttribute('aria-live')).toBeNull();
});

it('selects the log search text when the clipboard is unavailable', async () => {
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
  const root = await mount();
  const button = root.querySelector('.copy-log');
  button.click();
  await vi.waitFor(() => expect(root.querySelector('.copy-status').textContent).toBe('Text selected, copy it manually'));
  expect(button.textContent.trim()).toBe('Copy search text');
  expect(window.getSelection().toString()).toBe('requires earnings review for user 7, 2026-10');
});

it('clears exactly the reviewed snapshot and zero-based month after confirmation, then reloads', async () => {
  const root = await mount();
  listing = { holds: [], invalidMarkers: [] };
  root.querySelector('.clear-hold').click();
  await vi.waitFor(() => expect(root.querySelector('.holds-summary').textContent).toBe('No earnings are on hold.'));
  expect(confirm.mock.calls[0][1]).toContain('already part of a payout');
  const [[url, init]] = deletes();
  expect(url).toBe('/api/admin/earnings-holds/7/2026/9');
  expect(JSON.parse(init.body)).toEqual({ snapshot });
  expect(root.querySelector('.hold')).toBeNull();
  expect(alert).not.toHaveBeenCalled();
});

it('does nothing when the confirmation is cancelled', async () => {
  confirm.mockResolvedValue(false);
  const root = await mount();
  root.querySelector('.clear-hold').click();
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(deletes()).toHaveLength(0);
  expect(root.querySelector('.hold')).not.toBeNull();
});

it('warns that a month without saved earnings would be missing from the payout', async () => {
  listing = { holds: [{ ...hold, codes: ['INVALID_GOOGLE_REPORT'], saved: [] }], invalidMarkers: [] };
  const root = await mount();
  expect(root.querySelector('.hold').textContent).toContain('Not saved');
  expect(root.querySelector('.hold-warning').textContent).toContain('October 2026 were never saved');
  root.querySelector('.clear-hold').click();
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(confirm.mock.calls[0][1]).toContain('missing from the next payout');
  expect(confirm.mock.calls[0][1]).toContain('would clear the calculation problem and save its earnings');
});

it('shows every row of a month that was saved more than once', async () => {
  listing = { holds: [{ ...hold, codes: ['INVALID_GOOGLE_REPORT'], saved: [unpaidRow(10.5), ...hold.saved] }], invalidMarkers: [] };
  const root = await mount();
  const text = root.querySelector('.hold-stakes').textContent;
  for (const part of ['10.50', '1,234.50', 'Not paid yet / Already paid (payout #55)']) expect(text).toContain(part);
  expect(root.querySelector('.hold-warning').textContent).toContain('saved 2 times');
  root.querySelector('.clear-hold').click();
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  for (const part of ['saved 2 times', 'already part of a payout']) expect(confirm.mock.calls[0][1]).toContain(part);
  expect(confirm.mock.calls[0][1]).not.toContain('Recalculating this month would');
});

it('does not offer to recalculate a month whose downloads are deleted', async () => {
  const held = { ...hold, codes: ['INVALID_GOOGLE_REPORT'], saved: [] };
  listing = { holds: [held], invalidMarkers: [] };
  expect((await mount()).textContent).not.toContain('can no longer be recalculated');
  listing = { holds: [{ ...held, hasDownloads: false }], invalidMarkers: [] };
  const root = await mount();
  expect(root.querySelector('.recalculate-hold')).toBeNull();
  expect(root.textContent).toContain('can no longer be recalculated');
  root.querySelector('.clear-hold').click();
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(confirm.mock.calls[0][1]).toContain('can no longer be recalculated');
  expect(confirm.mock.calls[0][1]).toContain('Save its earnings in the database');
  expect(confirm.mock.calls[0][1]).not.toContain('Recalculating this month would');
});

it('names a damaged record instead of calling the downloads missing', async () => {
  const damaged = { ...hold, codes: ['INVALID_GOOGLE_REPORT'], saved: [], hasDownloads: false, damagedDownloads: 'earnings-downloads:7:2026:9' };
  listing = { holds: [damaged], invalidMarkers: [] };
  const root = await mount();
  expect(root.textContent).toContain('Correct earnings-downloads:7:2026:9');
  expect(root.textContent).not.toContain('are missing');
  expect(root.querySelector('.recalculate-hold')).toBeNull();
});

it('raises no alarm when the server does not report downloads', async () => {
  listing = { holds: [{ ...hold, codes: ['INVALID_GOOGLE_REPORT'], saved: [], hasDownloads: undefined }], invalidMarkers: [] };
  const root = await mount();
  expect(root.textContent).not.toContain('are missing');
  expect(root.querySelector('.recalculate-hold')).not.toBeNull();
});

it.each([
  ['unpaid', [unpaidRow(10)], 'Check its saved earnings'],
  ['paid', [{ amount: 10, payout: { id: 55, status: 'paid' } }], null],
  ['saved twice', [unpaidRow(10), unpaidRow(20)], null],
])('explains missing downloads of a month that is %s', async (_name, saved, message) => {
  listing = { holds: [{ ...hold, codes: ['INVALID_GOOGLE_REPORT'], saved, hasDownloads: false }], invalidMarkers: [] };
  const { textContent } = await mount();
  expect(textContent.includes('download records')).toBe(Boolean(message));
  if (message) expect(textContent).toContain(message);
});

it('recalculates after confirmation and shows the saved amount', async () => {
  listing = { holds: [{ ...hold, codes: ['INVALID_GOOGLE_REPORT'], saved: [] }], invalidMarkers: [] };
  const root = await mount();
  recalculated = { ok: true, status: 200, json: async () => ({ success: true, earnings: 321.5, remainingCodes: [] }) };
  listing = { holds: [], invalidMarkers: [] };
  root.querySelector('.recalculate-hold').click();
  await vi.waitFor(() => expect(root.querySelector('.hold')).toBeNull());
  expect(confirm.mock.calls[0][1]).toContain('No payout is started');
  const [url] = fetch.mock.calls.find(([, init]) => init?.method === 'POST');
  expect(url).toBe('/api/admin/earnings-holds/7/2026/9/recalculate');
  expect(alert.mock.calls[0][1]).toContain('321.50 saved for October 2026');
  expect(deletes()).toHaveLength(0);
});

it('shows why a recalculation failed and keeps the hold', async () => {
  listing = { holds: [{ ...hold, codes: ['INVALID_GOOGLE_REPORT'], saved: [] }], invalidMarkers: [] };
  const root = await mount();
  recalculated = { ok: false, status: 409, json: async () => ({ error: 'The Google earnings reports of this month are not available yet.' }) };
  root.querySelector('.recalculate-hold').click();
  await vi.waitFor(() => expect(alert).toHaveBeenCalledWith('ERROR', expect.stringContaining('not available yet')));
  expect(root.querySelector('.hold')).not.toBeNull();
});

it.each([
  ['a calculation problem', { codes: ['INVALID_GOOGLE_REPORT'], saved: [unpaidRow(10)] }, true],
  ['a missing month with a manual review', { codes: ['INVALID_GOOGLE_REPORT', 'GOOGLE_PURCHASE_REVIEW_REQUIRED'], saved: [] }, true],
  ['a saved month with a manual review', { codes: ['INVALID_GOOGLE_REPORT', 'GOOGLE_PURCHASE_REVIEW_REQUIRED'], saved: [unpaidRow(10)] }, false],
  ['a manual review', { saved: [unpaidRow(10)] }, false],
  ['a month saved twice', { codes: ['INVALID_GOOGLE_REPORT'], saved: [unpaidRow(10), unpaidRow(20)] }, false],
  ['a month in a payout', { codes: ['INVALID_GOOGLE_REPORT'] }, false],
])('offers to recalculate %s: %#', async (_name, extra, offered) => {
  listing = { holds: [{ ...hold, ...extra }], invalidMarkers: [] };
  const root = await mount();
  expect(Boolean(root.querySelector('.recalculate-hold'))).toBe(offered);
});

it('reports a hold that changed after it was listed and shows the new state', async () => {
  const root = await mount();
  cleared = { ok: false, status: 409, json: async () => ({ error: 'Earnings holds changed. Reload and review them before clearing.' }) };
  listing = { holds: [{ ...hold, codes: [...hold.codes, 'MISSING_RAZORPAY_INR'] }], invalidMarkers: [] };
  root.querySelector('.clear-hold').click();
  await vi.waitFor(() => expect(root.querySelectorAll('.hold-reasons > li')).toHaveLength(2));
  expect(alert).toHaveBeenCalledWith('ERROR', expect.stringContaining('holds changed'));
});

it('shows damaged records without a way to clear them, and treats stored text as text', async () => {
  const value = '<img src=x onerror=alert(1)>';
  listing = {
    holds: [{ ...hold, user: { name: value, email: null }, codes: ['SOME_NEW_CODE'] }],
    invalidMarkers: [{ key: 'earnings-hold:7:bad', value, code: 'INVALID_MARKER' }],
  };
  const root = await mount();
  expect(root.querySelector('.holds-invalid').hidden).toBe(false);
  expect(root.querySelector('.holds-invalid').textContent).toContain('earnings-hold:7:bad');
  expect(root.querySelector('.holds-invalid button')).toBeNull();
  expect(root.querySelector('img')).toBeNull();
  expect(root.querySelector('.hold-reasons').textContent).toContain('SOME_NEW_CODE');
});

it('does not keep an outdated list when loading fails', async () => {
  const root = await mount();
  fetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: 'Database unavailable' }) });
  root.refreshButton.click();
  await vi.waitFor(() => expect(root.querySelector('.holds-summary').textContent).toBe('Database unavailable'));
  expect(root.querySelector('.hold')).toBeNull();
});

it('adds the developer, saved earnings and payout to each hold without touching its snapshot', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE user (id INTEGER PRIMARY KEY, name TEXT, email TEXT);
    CREATE TABLE payment (id INTEGER PRIMARY KEY, status INTEGER);
    CREATE TABLE plugin (id TEXT, name TEXT, price REAL, user_id INTEGER);
    INSERT INTO plugin VALUES ('example.plugin', 'Example Plugin', 199, 7), ('other.plugin', 'Other Plugin', 0, 7), ('third.plugin', 'Third Plugin', 49, 8), ('fourth.plugin', 'Fourth Plugin', 10, 9);
    CREATE TABLE purchase_order (id INTEGER PRIMARY KEY, amount INTEGER, currency TEXT, state INTEGER, created_at TEXT, order_id TEXT, plugin_id TEXT, provider TEXT DEFAULT 'google_play');
    CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
    INSERT INTO purchase_order (id, amount, currency, state, created_at) VALUES
      (1, 199, 'INR', 0, '2026-11-03 08:00:00'),
      (2, 5, 'USD', 0, '2025-08-14 10:32:05'),
      (3, 0, 'INR', 2, '2026-11-03 08:00:00'),
      (4, 10, 'INR', 0, '2025-08-14T10:32:05.000Z'),
      (6, 10, 'INR', NULL, '2026-11-03 08:00:00'),
      (7, 10, 'INR', ' ', '2026-11-03 08:00:00');
    CREATE TABLE user_earnings (id INTEGER PRIMARY KEY, user_id INTEGER, year INTEGER, month INTEGER, amount REAL, payment_id INTEGER);
    INSERT INTO user VALUES (7, 'Example Developer', 'dev@example.com');
    INSERT INTO payment VALUES (55, 1);
    INSERT INTO user_earnings VALUES (5, 9, '2026', '9', 5, 404), (1, 7, 2026, 9, 100.5, 55), (2, 7, 2026, 10, 20.1, NULL), (3, 7, 2025, 9, 10.2, NULL), (4, 8, 2026, 9, 999, NULL);
  `);
  const keptEarnings = (user, _year, month) => {
    if (user === 9) throw Object.assign(new Error('Damaged'), { code: 'INVALID_KEPT_DOWNLOADS', key: 'earnings-downloads:9:2026:9' });
    if (user === 10) throw new Error('Database unavailable');
    return month === 11 ? 0 : null;
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync('server/lib/earningsHoldDetails.js', 'utf8'), {
    module,
    console: { error() {} },
    require: (name) => {
      if (name === './downloadHistory') return { isComplete: (_year, month) => month === 10, keptEarnings };
      if (name === '../entities/entity') return { execSql: async (sql, values) => db.prepare(sql).all(...values) };
      if (name === '../entities/payment') return { STATUS_NONE: 0, STATUS_PAID: 1, STATUS_INITIATED: 2 };
      if (name === '../entities/purchaseOrder')
        return { STATE_PURCHASED: 0, STATE_CANCELED: 1, STATE_PENDING: 2, PROVIDER_GOOGLE_PLAY: 'google_play' };
      if (name === './earningsReview') return { monthMarkers: (user, year, month) => ({ base: `earnings-hold:${user}:${year}:${month}` }) };
      return {};
    },
  });
  const details = module.exports;
  const base = (extra) => ({ userId: 7, year: 2026, month: 9, codes: ['A'], snapshot, ...extra });
  const [paid, unpaid, unsaved, missing] = await details([base(), base({ month: 10 }), base({ month: 11 }), base({ userId: 99 })]);
  const [orphan] = await details([base({ userId: 9 })]);
  expect(orphan).toMatchObject({
    saved: [{ amount: 5, payout: { id: 404, status: 'unknown' } }],
    hasDownloads: false,
    damagedDownloads: 'earnings-downloads:9:2026:9',
  });
  await expect(details([base({ userId: 10 })])).rejects.toThrow('Database unavailable');
  expect(paid).toEqual({
    ...base(),
    orders: [],
    user: { name: 'Example Developer', email: 'dev@example.com' },
    saved: [{ amount: 100.5, payout: { id: 55, status: 'paid' } }],
    hasDownloads: false,
    unpaidBalance: 30.3,
  });
  expect(paid.snapshot).toBe(snapshot);
  expect(unpaid).toMatchObject({ saved: [unpaidRow(20.1)], hasDownloads: true });
  expect(unsaved).toMatchObject({ saved: [], unpaidBalance: 30.3, hasDownloads: true });
  expect(missing).toMatchObject({ user: null, saved: [], unpaidBalance: 0 });
  // Migration 020 keeps months that were saved twice.
  db.exec('INSERT INTO user_earnings VALUES (9, 7, 2026, 9, 60, NULL), (6, 7, 2026, 9, 50, 404)');
  const [repeated] = await details([base()]);
  expect(repeated.saved).toEqual([
    { amount: 100.5, payout: { id: 55, status: 'paid' } },
    { amount: 50, payout: { id: 404, status: 'unknown' } },
    unpaidRow(60),
  ]);
  const order = (id, pluginId) => ({ id, orderId: `GPA.${id}`, pluginId, createdAt: '2025-08-14 10:32:05', code: 'A' });
  const [withOrders] = await details([base({ orders: [order(1, 'example.plugin'), order(2, 'missing.plugin'), order(3, null)] })]);
  expect(withOrders.orders.map(({ pluginName }) => pluginName)).toEqual(['Example Plugin', null, null]);
  expect(withOrders.orders.map(({ amount, currency }) => [amount, currency])).toEqual([
    [199, 'INR'],
    [5, 'USD'],
    [null, null],
  ]);
  // Only a purchased order with a new date has completed; order 3 is still pending.
  expect(withOrders.orders.map(({ completedAt }) => completedAt)).toEqual(['2026-11-03 08:00:00', null, null]);
  expect(withOrders.orders.map(({ state }) => state)).toEqual(['purchased', 'purchased', 'pending']);
  // The same instant written as ISO with milliseconds has not moved.
  const [iso] = await details([base({ orders: [order(4, null), order(5, null)] })]);
  expect(iso.orders.map(({ completedAt, state }) => [completedAt, state])).toEqual([
    [null, 'purchased'],
    [null, 'missing'],
  ]);
  // No completion without the date saved with the hold, and no purchased state from an empty column.
  const [noBaseline] = await details([base({ orders: [{ ...order(1, null), createdAt: null }, order(6, null), order(7, null)] })]);
  expect(noBaseline.orders.map(({ completedAt, state }) => [completedAt, state])).toEqual([
    [null, 'purchased'],
    [null, 'unknown'],
    [null, 'unknown'],
  ]);
  expect(withOrders.paidPlugins).toBeUndefined();
  const google = 'GOOGLE_PURCHASE_REVIEW_REQUIRED';
  const [unknown, other] = await details([base({ codes: [google] }), base({ userId: 8, codes: [google] })]);
  expect(unknown.paidPlugins).toEqual([{ id: 'example.plugin', name: 'Example Plugin', price: 199 }]);
  expect(other.paidPlugins).toEqual([{ id: 'third.plugin', name: 'Third Plugin', price: 49 }]);
  // Orders of another reason do not identify the Google sale.
  const [otherReason] = await details([base({ codes: [google, 'B'], orders: [{ ...order(1, 'example.plugin'), code: 'B' }] })]);
  expect(otherReason.paidPlugins).toHaveLength(1);

  // A hold saved without its order is matched to the developer's Google order that completed when it was placed.
  db.exec(`
    INSERT INTO app_config VALUES
      ('earnings-hold:7:2025:7:${google}', '{}', '2026-11-27 19:30:02'),
      ('earnings-hold:8:2025:7', '${google}', '2026-11-27 19:30:02'),
      ('earnings-hold:9:2025:7', '{}', '2026-11-27 19:30:02'),
      ('earnings-hold:7:2025:6:OTHER_REASON', '{"code":"OTHER_REASON","orders":[{"id":26}]}', '2026-11-27 19:30:02');
    INSERT INTO purchase_order (id, amount, currency, state, created_at, order_id, plugin_id, provider) VALUES
      (20, 99, 'INR', 0, '2026-11-27T19:30:02.000Z', 'GPA.20', 'example.plugin', 'google_play'),
      (21, 99, 'INR', 0, '2026-11-27 19:20:00', 'GPA.21', 'example.plugin', 'google_play'),
      (22, 99, 'INR', 0, '2026-11-27 19:30:02', 'pay_22', 'example.plugin', 'razorpay'),
      (23, 49, 'INR', 0, '2026-11-27 19:29:40', 'GPA.23', 'third.plugin', NULL),
      (26, 99, 'INR', 0, '2026-11-27 19:30:02', 'GPA.26', 'example.plugin', 'google_play'),
      (27, 10, 'INR', 2, '2026-11-27 19:30:02', 'GPA.27', 'fourth.plugin', 'google_play');
  `);
  const august = (extra) => base({ year: 2025, month: 7, codes: [google], ...extra });
  const [found, legacyKey, notHeld] = await details([august(), august({ userId: 8 }), august({ month: 6 })]);
  expect(found.orders).toEqual([
    expect.objectContaining({
      id: 20,
      orderId: 'GPA.20',
      pluginName: 'Example Plugin',
      matched: true,
      completedAt: '2026-11-27T19:30:02.000Z',
      state: 'purchased',
    }),
  ]);
  expect(found.paidPlugins).toBeUndefined();
  expect(found.snapshot).toBe(snapshot);
  // Markers keyed by the month alone, and orders with no provider recorded, are Google's.
  expect(legacyKey.orders.map(({ id }) => id)).toEqual([23]);
  expect(notHeld.orders).toEqual([]);
  expect(notHeld.paidPlugins).toHaveLength(1);
  // A matched order that is still pending is shown, but not marked as completed.
  const [pendingMatch] = await details([august({ userId: 9 })]);
  expect(pendingMatch.orders).toEqual([expect.objectContaining({ id: 27, matched: true, completedAt: null, state: 'pending' })]);
  // A hold that saved its order is not matched by time.
  const [saved] = await details([august({ orders: [{ ...order(1, 'example.plugin'), code: google }] })]);
  expect(saved.orders.map(({ id }) => id)).toEqual([1]);
  expect(await details([])).toHaveLength(0);
  db.close();
});
