// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import moment from 'moment';
import createRefreshButton from '../../client/components/refreshButton';
import * as ui from '../../client/components/ui';
import * as skeleton from '../../client/components/ui/skeleton';
import * as formatNumber from '../../client/lib/formatNumber';
import * as pluginIcon from '../../client/lib/pluginIcon';

// Render the actual lists without the styles, charts and dialogs that they import.
const compile = (name, folder = 'pages/admin') =>
  transformSync(fs.readFileSync(`client/${folder}/${name}.js`, 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  }).code;
const code = { Sponsors: compile('sponsors'), Plugins: compile('plugins'), Users: compile('users') };
const segments = compile('segments', 'components/ui');
let lifecycle;
let components;
let insights;
let select;
let prompt;
const sponsor = { id: 1, name: 'Sponsor', tier: 1, email: 'sponsor@example.com', status: 0 };
const plugin = {
  id: 'example.plugin',
  name: 'Example',
  version: '1.2.0',
  author: 'Developer',
  status: 1,
  status_text: 'approved',
  supported_editor: 'all',
  downloads: 10,
};
const user = { id: 1, name: 'Example user', email: 'example@example.com' };
const response = (data) => ({ ok: true, json: async () => data });

beforeEach(() => {
  lifecycle = new AbortController();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url) => {
      if (url.includes('users')) return response({ users: [user], pages: 2 });
      if (url.includes('sponsors')) return response({ sponsors: [sponsor], pages: 2 });
      return response({ plugins: [plugin], pages: 2, total: 11 });
    }),
  );
  insights = vi.fn(async () => true);
  select = vi.fn();
  prompt = vi.fn();
  const Input = ({ type, options, label: _label, inputRef, ...props }) => {
    if (type !== 'select') return tag('input', { type, ...props });
    const field = tag(
      'select',
      props,
      (options || []).map((option) => tag('option', { value: option.value, textContent: option.label })),
    );
    if (inputRef) inputRef.el = field;
    if (props.value != null) field.value = props.value;
    return field;
  };
  const run = (source, modules) => {
    const module = { exports: {} };
    vm.runInNewContext(source, {
      module,
      exports: module.exports,
      require: (name) => {
        const mocked = modules[name];
        return mocked ? { __esModule: true, default: mocked, ...mocked } : { __esModule: true, default: vi.fn() };
      },
      tag,
      AbortController,
      console,
      setTimeout: (...args) => setTimeout(...args),
      clearTimeout: (...args) => clearTimeout(...args),
      fetch: (...args) => fetch(...args),
    });
    return module.exports.default;
  };
  const modules = {
    moment,
    'html-tag-js/ref': Ref,
    'html-tag-js/reactive': Reactive,
    'components/refreshButton': createRefreshButton,
    'components/input': Input,
    'components/dialogs/select': (...args) => select(...args),
    'components/dialogs/prompt': (...args) => prompt(...args),
    'lib/formatNumber': formatNumber,
    'lib/pluginIcon': pluginIcon,
    'components/ui/segments': run(segments, {}),
    'components/ui': ui,
    'components/ui/skeleton': skeleton,
    'components/ui/board': () => ({ root: document.createElement('div'), update: vi.fn() }),
    './userGrowth': () => vi.fn(),
    './listInsights': Object.assign(() => insights, { showList: vi.fn() }),
  };
  components = Object.fromEntries(Object.entries(code).map(([name, source]) => [name, run(source, modules)]));
});
afterEach(() => {
  lifecycle.abort();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function mount(name) {
  const root = components[name]({ signal: lifecycle.signal });
  document.body.replaceChildren(root);
  await vi.waitFor(() => expect(root.refreshButton.disabled).toBe(false));
  return root;
}

it('refreshes the current sponsor page without clearing the table during the request', async () => {
  const root = await mount('Sponsors');
  root.querySelector('[title="Next page"]').click();
  await vi.waitFor(() => expect(root.querySelector('.pagination').textContent).toMatch(/2\s*\/\s*2/));
  const row = root.querySelector('tbody tr');
  let finish;
  fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  root.refreshButton.click();
  expect(fetch.mock.calls.at(-1)[0]).toBe('/api/admin/sponsors?page=2&limit=10');
  expect(root.querySelector('tbody tr')).toBe(row);
  finish(response({ sponsors: [{ ...sponsor, name: 'Updated sponsor' }], pages: 2 }));
  await vi.waitFor(() => expect(root.textContent).toContain('Updated sponsor'));
});

it('shows cancellation and its reason even after a sponsor term expires', async () => {
  fetch.mockResolvedValueOnce(
    response({
      sponsors: [
        { ...sponsor, status: 1, expires_at: '2000-01-01', reason: 'APPLE_REFUND_OR_REVOCATION' },
        { ...sponsor, id: 2, status: 0, expires_at: '2000-01-01', reason: null },
        { ...sponsor, id: 3, status: 2, expires_at: '2000-01-01', reason: null },
        { ...sponsor, id: 4, status: 0, expires_at: null, reason: null },
        { ...sponsor, id: 5, status: 0, expires_at: '2999-01-01', reason: null },
      ],
      pages: 1,
    }),
  );
  const root = await mount('Sponsors');
  const rows = root.querySelectorAll('tbody tr');
  expect(rows[0].children[4].textContent.trim()).toBe('Canceled');
  expect(rows[0].children[5].textContent.trim()).toBe('Refunded or revoked by Apple');
  expect(rows[0].querySelector('.ui-badge').dataset.tone).toBeUndefined();
  expect(rows[1].children[4].textContent.trim()).toBe('Expired');
  expect(rows[1].querySelector('.ui-badge').dataset.tone).toBe('bad');
  expect(rows[1].children[5].textContent.trim()).toBe('—');
  expect(rows[2].children[4].textContent.trim()).toBe('Pending');
  expect(rows[3].children[4].textContent.trim()).toBe('Pending');
  expect(rows[4].children[4].textContent.trim()).toBe('Active');
});

it('refreshes plugins with the current search, status, and page and keeps existing rows visible', async () => {
  const root = await mount('Plugins');
  const search = root.querySelector('input');
  search.value = 'example';
  search.dispatchEvent(new Event('input'));
  const filter = root.querySelector('select');
  filter.value = '1';
  filter.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(root.querySelector('[title="Next page"]').disabled).toBe(false));
  root.querySelector('[title="Next page"]').click();
  await vi.waitFor(() => expect(root.querySelector('.pagination').textContent).toMatch(/2\s*\/\s*2/));
  const row = root.querySelector('tbody tr');
  let finish;
  fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  root.refreshButton.click();
  expect(fetch.mock.calls.at(-1)[0]).toBe('/api/admin/plugins?page=2&limit=10&status=1&search=example');
  expect(root.querySelector('tbody tr')).toBe(row);
  finish(response({ plugins: [{ ...plugin, name: 'Updated plugin' }], pages: 2, total: 11 }));
  await vi.waitFor(() => expect(root.textContent).toContain('Updated plugin'));
});

it('names the plugin and its version, and sends the plugin as it is shown with a new status', async () => {
  const shown = { version: '1.2.0', status_text: 'pending', created_at: '2026-01-01 00:00:00' };
  fetch.mockResolvedValueOnce(response({ plugins: [{ ...plugin, ...shown, status: 0 }], pages: 1, total: 1 }));
  const root = await mount('Plugins');
  select.mockResolvedValue('Approved');
  root.querySelector('[data-action="update-status"]').click();
  await vi.waitFor(() => expect(fetch.mock.calls.some(([, options]) => options?.method === 'PATCH')).toBe(true));
  expect(select.mock.calls[0][0]).toBe('Status of Example v1.2.0');
  const [url, { body }] = fetch.mock.calls.find(([, options]) => options?.method === 'PATCH');
  expect(url).toBe('/api/admin/plugin');
  expect(JSON.parse(body)).toEqual({ id: 'example.plugin', status: 1, shown });
});

it('shows the plugin as it is now after a refusal, so that the admin can go on', async () => {
  const root = await mount('Plugins');
  select.mockResolvedValue('Rejected');
  fetch.mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'This plugin has changed' }) });
  fetch.mockResolvedValueOnce(response({ plugins: [{ ...plugin, version: '2.0.0' }], pages: 1, total: 1 }));
  root.querySelector('[data-action="update-status"]').click();
  await vi.waitFor(() => expect(root.textContent).toContain('2.0.0'));
});

it('ignores a late plugin refresh after the filter changes', async () => {
  const root = await mount('Plugins');
  let finish;
  fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  root.refreshButton.click();
  const requestSignal = fetch.mock.calls.at(-1)[1].signal;
  const filter = root.querySelector('select');
  filter.value = '2';
  filter.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(root.querySelector('tbody').textContent).toContain('Example'));
  expect(requestSignal.aborted).toBe(true);
  finish(response({ plugins: [{ ...plugin, name: 'Stale result' }], pages: 2, total: 11 }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(root.textContent).not.toContain('Stale result');
});

it.each(['Sponsors', 'Plugins', 'Users'])('keeps the current %s rows on a refresh failure', async (name) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const root = await mount(name);
  const row = root.querySelector('tbody tr');
  fetch.mockResolvedValueOnce({ ok: false });
  root.refreshButton.click();
  await vi.waitFor(() => expect(root.refreshButton.dataset.state).toBe('error'));
  expect(root.querySelector('tbody tr')).toBe(row);
});

it('refreshes users on the current page with both search fields without clearing existing rows', async () => {
  const root = await mount('Users');
  for (const [name, value] of [
    ['name', 'Example User'],
    ['email', 'example@example.com'],
  ]) {
    const input = root.querySelector(`input[name=${name}]`);
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }
  await vi.waitFor(() => expect(fetch.mock.calls.at(-1)[0]).toContain('email=example%40example.com'));
  root.querySelector('[title="Next page"]').click();
  await vi.waitFor(() => expect(root.querySelector('.pagination').textContent).toMatch(/2\s*\/\s*2/));
  const row = root.querySelector('tbody tr');
  let finish;
  fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  root.refreshButton.click();
  expect(fetch.mock.calls.at(-1)[0]).toBe('/api/admin/users?page=2&limit=10&name=Example%20User&email=example%40example.com');
  expect(root.querySelector('tbody tr')).toBe(row);
  finish(response({ users: [{ ...user, name: 'Updated user' }], pages: 2 }));
  await vi.waitFor(() => expect(root.textContent).toContain('Updated user'));
});

it('shows an actionable initial plugin error and recovers on refresh', async () => {
  fetch.mockResolvedValueOnce({ ok: false, status: 503 });
  const root = await mount('Plugins');
  expect(root.querySelector('.error-cell').textContent).toContain('503');
  expect(root.querySelector('.pagination small').textContent).toBe('');
  root.refreshButton.click();
  await vi.waitFor(() => expect(root.querySelector('tbody').textContent).toContain('Example'));
  expect(root.querySelector('.pagination small').textContent).toContain('Showing');
});

it('cancels the pending plugin search when the status filter changes', async () => {
  const root = await mount('Plugins');
  vi.useFakeTimers();
  const search = root.querySelector('input');
  search.value = 'example';
  search.dispatchEvent(new Event('input'));
  const filter = root.querySelector('select');
  filter.value = '1';
  filter.dispatchEvent(new Event('change'));
  await vi.advanceTimersByTimeAsync(500);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls.at(-1)[0]).toContain('status=1&search=example');
});

const listCases = [
  ['Sponsors', 'sponsors', sponsor],
  ['Users', 'users', user],
  ['Plugins', 'plugins', plugin],
];
it.each(['Users', 'Plugins'])('starts a pending %s search on page one when refresh is clicked', async (name) => {
  const root = await mount(name);
  root.querySelector('.navigate_next').click();
  await vi.waitFor(() => expect(root.querySelector('.pagination').textContent).toMatch(/2\s*\/\s*2/));
  vi.useFakeTimers();
  const search = root.querySelector('input');
  search.value = 'new query';
  search.dispatchEvent(new Event('input'));
  root.refreshButton.click();
  expect(fetch.mock.calls.at(-1)[0]).toContain('page=1');
  expect(fetch.mock.calls.at(-1)[0]).toMatch(/(?:name|search)=new%20query/);
  await vi.advanceTimersByTimeAsync(600);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it.each(['Users', 'Sponsors'])('shows %s pagination failures without removing existing rows and clears them on recovery', async (name) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const root = await mount(name);
  const row = root.querySelector('tbody tr');
  fetch.mockResolvedValueOnce({ ok: false });
  root.querySelector('.navigate_next').click();
  await vi.waitFor(() => expect(root.querySelector('[role=alert]')?.textContent).toContain('Failed to load'));
  expect(row.isConnected).toBe(true);
  expect(root.querySelector('.pagination').textContent).toMatch(/1\s*\/\s*2/);
  root.refreshButton.click();
  await vi.waitFor(() => expect(root.querySelector('[role=alert]')).toBeNull());
});

it.each(listCases)('refreshes the last remaining page when %s pagination shrinks', async (name, key, row) => {
  const root = await mount(name);
  root.querySelector('.navigate_next').click();
  await vi.waitFor(() => expect(root.querySelector('.pagination').textContent).toMatch(/2\s*\/\s*2/));
  fetch.mockResolvedValueOnce(response({ [key]: [], pages: 1, total: 1 }));
  fetch.mockResolvedValueOnce(response({ [key]: [row], pages: 1, total: 1 }));
  root.refreshButton.click();
  await vi.waitFor(() => expect(root.querySelector('.pagination').textContent).toMatch(/1\s*\/\s*1/));
  expect(fetch.mock.calls.at(-1)[0]).toContain('page=1');
  expect(root.querySelector('tbody').textContent).toContain(row.name);
});

it.each(listCases)('shows 0/0 when a refreshed %s list becomes empty', async (name, key) => {
  const root = await mount(name);
  fetch.mockResolvedValueOnce(response({ [key]: [], pages: 0, total: 0 }));
  root.refreshButton.click();
  await vi.waitFor(() => expect(root.querySelector('.pagination').textContent).toMatch(/0\s*\/\s*0/));
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([
  ['Users', 'Pro', '/api/admin/users?page=1&limit=10&filter=pro'],
  ['Sponsors', 'Expired', '/api/admin/sponsors?page=1&limit=10&status=expired'],
])('filters %s from the first page', async (name, label, url) => {
  const root = await mount(name);
  root.querySelector('.navigate_next').click();
  await vi.waitFor(() => expect(root.querySelector('.pagination').textContent).toMatch(/2\s*\/\s*2/));
  const button = [...root.querySelectorAll('.segments button')].find(({ textContent }) => textContent.trim() === label);
  button.click();
  expect(fetch.mock.calls.at(-1)[0]).toBe(url);
  expect(button.getAttribute('aria-pressed')).toBe('true');
  await vi.waitFor(() => expect(root.querySelector('.pagination').textContent).toMatch(/1\s*\/\s*2/));
});

it('shows when an amount is only the price of the tier', async () => {
  fetch.mockResolvedValueOnce(
    response({
      sponsors: [
        { ...sponsor, amount: 1000, estimated: true },
        { ...sponsor, id: 2, amount: 500, estimated: false },
        { ...sponsor, id: 3 },
      ],
      pages: 1,
    }),
  );
  const root = await mount('Sponsors');
  expect([...root.querySelectorAll('.amount-cell')].map(({ textContent }) => textContent)).toEqual(['≈ ₹1,000', '₹500', '—']);
});

it('refreshes the statistics with the list and reports when they fail', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const root = await mount('Users');
  expect(insights).toHaveBeenCalledOnce();
  insights.mockResolvedValueOnce(false);
  root.refreshButton.click();
  await vi.waitFor(() => expect(root.refreshButton.dataset.state).toBe('error'));
  expect(root.querySelector('tbody').textContent).toContain('Example user');
});

it('keeps the plugins of the last page when the next one fails, but not those of another filter', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const root = await mount('Plugins');
  const row = root.querySelector('tbody tr');
  fetch.mockResolvedValueOnce({ ok: false, status: 503 });
  root.querySelector('.navigate_next').click();
  expect(root.querySelector('tbody tr')).toBe(row);
  await vi.waitFor(() => expect(root.querySelector('[role=alert]')?.textContent).toContain('Failed to load plugins'));
  expect(row.isConnected).toBe(true);
  expect(root.querySelector('.pagination').textContent).toMatch(/1\s*\/\s*2/);
  fetch.mockResolvedValueOnce({ ok: false, status: 503 });
  const filter = root.querySelector('select');
  filter.value = '2';
  filter.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(root.querySelector('.error-cell').textContent).toContain('503'));
  expect(row.isConnected).toBe(false);
});

it('does not keep the plugins from before a change when the reload after it fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const root = await mount('Plugins');
  const row = root.querySelector('tbody tr');
  fetch.mockResolvedValueOnce(response({}));
  fetch.mockResolvedValueOnce({ ok: false, status: 503 });
  root.querySelector('[data-action=toggle-featured]').click();
  await vi.waitFor(() => expect(root.querySelector('.error-cell')?.textContent).toContain('503'));
  expect(fetch.mock.calls.at(-2)[1].method).toBe('PATCH');
  expect(row.isConnected).toBe(false);
});

it('does not keep the plugins from before a change when a refresh replaces the reload and fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const root = await mount('Plugins');
  const row = root.querySelector('tbody tr');
  fetch.mockResolvedValueOnce(response({}));
  fetch.mockImplementationOnce(
    (_, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('', 'AbortError')))),
  );
  root.querySelector('[data-action=toggle-featured]').click();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  expect(row.isConnected).toBe(true);
  fetch.mockResolvedValueOnce({ ok: false, status: 503 });
  root.refreshButton.click();
  await vi.waitFor(() => expect(root.querySelector('.error-cell')?.textContent).toContain('503'));
  expect(row.isConnected).toBe(false);

  // Rows that are loaded after that are kept again.
  root.querySelector('select').dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(root.querySelector('tbody tr[id]')).not.toBeNull());
  fetch.mockResolvedValueOnce({ ok: false, status: 503 });
  root.querySelector('.navigate_next').click();
  await vi.waitFor(() => expect(root.querySelector('[role=alert]')).not.toBeNull());
  expect(root.querySelector('tbody tr[id]')).not.toBeNull();
});

it('changes what a developer may publish, with a reason', async () => {
  const root = await mount('Users');
  const badge = () => root.querySelector('tbody .ui-badge');
  expect(badge().textContent).toBe('Normal');
  // Reachable with the keyboard.
  expect(badge().tagName).toBe('BUTTON');

  // Closing one of the dialogs changes nothing.
  select.mockResolvedValueOnce(null);
  badge().click();
  select.mockImplementation(async (_title, options) => options.find((option) => option.startsWith('Suspended')));
  prompt.mockResolvedValueOnce(null);
  badge().click();
  await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
  expect(fetch).toHaveBeenCalledTimes(1);

  prompt.mockResolvedValueOnce('Copies');
  fetch.mockResolvedValueOnce(response({ status: 'suspended', reason: 'Copies', changedAt: '2026-01-02 12:00:00', changedBy: 'Admin' }));
  badge().click();
  await vi.waitFor(() => expect(badge().textContent).toBe('Suspended'));
  const [url, options] = fetch.mock.calls.at(-1);
  expect(url).toBe('/api/admin/user/1/developer-status');
  expect(JSON.parse(options.body)).toEqual({ status: 'suspended', reason: 'Copies' });
  expect(badge().title).toBe('Suspended since 02-01-26, by Admin: Copies');
});

it('reloads the restricted list after a status changed', async () => {
  const root = await mount('Users');
  const restricted = [...root.querySelectorAll('.segments button')].find(({ textContent }) => textContent.trim() === 'Restricted');
  fetch.mockResolvedValueOnce(response({ users: [{ ...user, developer_status: { status: 'limited', reason: 'Copies' } }], pages: 1 }));
  restricted.click();
  await vi.waitFor(() => expect(root.querySelector('tbody .ui-badge').textContent).toBe('Limited'));

  select.mockImplementation(async (_title, options) => options.find((option) => option.startsWith('Normal')));
  prompt.mockResolvedValueOnce('Fixed');
  fetch.mockResolvedValueOnce(response({ status: 'normal', reason: 'Fixed' }));
  fetch.mockResolvedValueOnce(response({ users: [], pages: 0 }));
  root.querySelector('tbody .ui-badge').click();
  await vi.waitFor(() => expect(root.querySelector('tbody').textContent).toBe('No users found'));
  expect(fetch.mock.calls.at(-1)[0]).toBe('/api/admin/users?page=1&limit=10&filter=restricted');
  expect(root.querySelector('.pagination').textContent).toMatch(/0\s*\/\s*0/);
});

it('shows no publishing status for admins', async () => {
  fetch.mockResolvedValueOnce(response({ users: [{ ...user, role: 'admin' }], pages: 1 }));
  const root = await mount('Users');
  expect(root.querySelector('tbody .ui-badge')).toBeNull();
});
