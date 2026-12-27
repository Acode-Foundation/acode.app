import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';

const source = transformSync(fs.readFileSync('client/pages/user/transferRequests.js', 'utf8'), {
  configFile: false,
  babelrc: false,
  presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
}).code;

const INCOMING = { id: 4, plugin_id: 'acode.test', plugin_name: 'Test Plugin', from_name: 'Owner', expires_at: '2026-12-09 10:00:00' };
const OUTGOING = {
  id: 5,
  plugin_id: 'acode.mine',
  plugin_name: 'Mine',
  to_name: 'Friend',
  to_email: 'friend@example.com',
  expires_at: '2026-12-09 10:00:00',
};
let alert;
let confirm;
let fetch;
let root;
let location;
let history;
let lists;
let answers;

beforeEach(() => {
  alert = vi.fn();
  confirm = vi.fn().mockResolvedValue(true);
  lists = { incoming: [INCOMING], outgoing: [OUTGOING] };
  answers = {};
  fetch = vi.fn(async (url) => {
    if (url === '/api/plugin/transfer-requests') return { ok: true, json: async () => lists };
    const body = answers[url] || { message: 'ok' };
    return { ok: !body.error, json: async () => body };
  });
  root = { hidden: true, children: [], replaceChildren: vi.fn((...nodes) => (root.children = nodes)), querySelector: () => null };
  location = { href: 'https://acode.app/profile?transfer=4&tab=plugins', replace: vi.fn() };
  history = { state: {}, replaceState: vi.fn() };
});

async function render(highlight = null) {
  load()({ highlight });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/plugin/transfer-requests'));
  await new Promise((resolve) => setTimeout(resolve));
}

const rows = () => findAll(root.children, (node) => node.tagName === 'li');
const button = (row, text) => findAll(row, (node) => node.tagName === 'button' && text.test(node.children.join(''))).at(0);
const text = (node) => findAll(node, (child) => typeof child === 'string').join('');

async function click(row, label) {
  const target = button(row, label);
  target.closest = () => ({ querySelectorAll: () => [target] });
  await target.onclick({ currentTarget: target });
}

it('renders nothing without requests', async () => {
  lists = { incoming: [], outgoing: [] };
  await render();
  expect(root.replaceChildren).not.toHaveBeenCalled();
  expect(root.hidden).toBe(true);
});

it('renders nothing when the requests cannot be loaded', async () => {
  fetch.mockRejectedValueOnce(new Error('offline'));
  load()({ highlight: null });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve));
  expect(root.replaceChildren).not.toHaveBeenCalled();
  expect(root.hidden).toBe(true);
});

it('lists requests to answer and requests sent', async () => {
  await render();
  expect(root.hidden).toBe(false);
  const [incoming, outgoing] = rows();
  expect(text(incoming)).toContain('Owner wants to transfer Test Plugin to you');
  expect(button(incoming, /Accept/)).toBeDefined();
  expect(button(incoming, /Decline/)).toBeDefined();
  expect(text(outgoing)).toContain('Waiting for Friend (friend@example.com) to accept Mine');
  expect(button(outgoing, /Cancel request/)).toBeDefined();
  expect(button(outgoing, /Accept/)).toBeUndefined();
});

it('accepts after confirming, then opens the new plugins', async () => {
  await render();
  await click(rows()[0], /Accept/);
  expect(confirm).toHaveBeenCalledWith('Accept plugin transfer?', expect.stringContaining('Accept only if you know Owner'), {
    okLabel: 'Accept transfer',
  });
  expect(fetch).toHaveBeenCalledWith('/api/plugin/transfer-requests/4/accept', { method: 'POST' });
  expect(alert).toHaveBeenCalledWith('Transfer accepted', 'You are now the owner of “Test Plugin”.', expect.any(Function), false, {
    variant: 'success',
  });
  alert.mock.calls[0][2]();
  expect(location.replace).toHaveBeenCalledWith('/profile?tab=plugins');
});

it('does nothing when the confirmation is dismissed', async () => {
  confirm.mockResolvedValue(false);
  await render();
  await click(rows()[0], /Decline/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  ['decline', 0, /Decline/, 4],
  ['cancel', 1, /Cancel request/, 5],
])('sends a %s and reloads the profile', async (action, index, label, id) => {
  await render();
  await click(rows()[index], label);
  expect(fetch).toHaveBeenCalledWith(`/api/plugin/transfer-requests/${id}/${action}`, { method: 'POST' });
  expect(location.replace).toHaveBeenCalledWith('/profile');
});

it('shows the server error and enables the buttons again', async () => {
  answers['/api/plugin/transfer-requests/4/accept'] = { error: 'This plugin has an update waiting for review.' };
  await render();
  const row = rows()[0];
  await click(row, /Accept/);
  expect(alert).toHaveBeenCalledWith('Error', 'This plugin has an update waiting for review.');
  expect(button(row, /Accept/).disabled).toBe(false);
  expect(location.replace).not.toHaveBeenCalled();
});

it('highlights the request the email linked to and removes it from the address', async () => {
  await render('4');
  expect(rows()[0].className).toContain('is-highlighted');
  expect(rows()[1].className).not.toContain('is-highlighted');
  expect(history.replaceState).toHaveBeenCalledWith(history.state, 'Profile', '/profile?tab=plugins');
  expect(alert).not.toHaveBeenCalled();
});

it('says so when the linked request is not for this account', async () => {
  await render('99');
  expect(alert).toHaveBeenCalledWith('Transfer request', expect.stringContaining('not sent to this account'));
});

function load() {
  const module = { exports: {} };
  const dependencies = {
    'components/dialogs/alert': alert,
    'components/dialogs/confirm': confirm,
    'html-tag-js/ref': () => ({ el: root }),
    'lib/efficiency': { scrollBehavior: () => 'smooth' },
    'lib/helpers': { showLoading: vi.fn(), hideLoading: vi.fn() },
  };
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    tag: element,
    URL,
    Date,
    Number,
    String,
    Array,
    fetch,
    console: { error: vi.fn() },
    history,
    document: { title: 'Profile' },
    window: { location },
    require: (name) => {
      if (!(name in dependencies)) throw new Error(`Unexpected import ${name}`);
      return dependencies[name];
    },
  });
  return module.exports.default;
}

function element(name, ...args) {
  const props = args.find((value) => value && typeof value === 'object' && !Array.isArray(value)) || {};
  const children = (args.find(Array.isArray) || []).flat(Infinity);
  if (typeof name === 'function') return name({ ...props, children });
  return { tagName: name, className: args.find((value) => typeof value === 'string'), children, ...props, ...props.attr };
}

function findAll(node, predicate, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, found);
    return found;
  }
  if (node === null || node === undefined || node === false) return found;
  if (predicate(node)) found.push(node);
  if (typeof node === 'object') findAll(node.children, predicate, found);
  return found;
}
