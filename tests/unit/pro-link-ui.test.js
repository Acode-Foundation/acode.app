// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import * as ui from '../../client/components/ui';
import * as empty from '../../client/components/ui/empty';
import * as skeleton from '../../client/components/ui/skeleton';
import * as relativeTime from '../../client/lib/relativeTime';
import * as proLink from '../../shared/proLink';

const alert = vi.fn();
const confirm = vi.fn(async () => true);
const prompt = vi.fn();
const fetch = vi.fn();
const common = { 'html-tag-js/reactive': Reactive, 'html-tag-js/ref': Ref, 'components/ui': ui, 'lib/relativeTime': relativeTime };
const Input = load('client/components/input/index.js', common);
const AjaxForm = load('client/components/ajaxForm/index.js', common);
const Segments = load('client/components/ui/segments.js', common);
const dialogs = { 'components/dialogs/alert': alert, 'components/dialogs/confirm': confirm, 'components/dialogs/prompt': prompt };
let user;

function load(file, dependencies) {
  const { code } = transformSync(fs.readFileSync(file, 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  });
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    tag,
    window,
    document,
    fetch,
    FormData,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    AbortController,
    console,
    require(name) {
      if (name.endsWith('.scss')) return {};
      if (!(name in dependencies)) throw new Error(`Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  });
  return module.exports.default;
}

const LinkPro = load('client/pages/linkPro/index.js', {
  ...common,
  ...dialogs,
  'components/input': Input,
  'components/ajaxForm': AjaxForm,
  'lib/helpers': {
    getLoggedInUser: async () => user,
    hideLoading() {},
    showLoading() {},
    loadingStart() {},
    loadingEnd() {},
    withRedirect: (url) => url,
  },
  '../../../shared/proLink': proLink,
});
const ProLinks = load('client/pages/admin/proLinks.js', {
  ...common,
  ...dialogs,
  'components/input': Input,
  'components/refreshButton': ({ onRefresh }) => ({ button: document.createElement('button'), run: onRefresh }),
  'components/ui/empty': empty,
  'components/ui/segments': Segments,
  'components/ui/skeleton': skeleton,
  '../../../shared/proLink': proLink,
});

const answer = (data, ok = true) => fetch.mockResolvedValueOnce({ ok, status: ok ? 200 : 409, json: async () => data });
const request = { store: 'google_play', orderId: 'GPA.1234-5678-9012-34567', createdAt: '2026-12-01 10:00:00', reason: null };
const buttonNamed = (root, text) => [...root.querySelectorAll('button')].find((button) => button.textContent.trim() === text);

beforeEach(() => {
  vi.resetAllMocks();
  confirm.mockResolvedValue(true);
  user = { id: 50, email: 'ann@example.com', acode_pro: 0 };
});

async function openPage(shown) {
  answer({ request: shown });
  const page = await LinkPro();
  document.body.replaceChildren(page);
  return page;
}

it('names the account, explains the order id of the chosen store and shows why the server refused it', async () => {
  const page = await openPage(null);
  const form = page.querySelector('form');
  expect(form.textContent).toContain('ann@example.com');
  expect(form.querySelector('[name=receipt]').accept).toContain('application/pdf');

  const store = form.querySelector('[name=store]');
  store.value = 'google_play';
  store.dispatchEvent(new Event('change'));
  expect(form.textContent).toContain('It looks like GPA.1234-5678-9012-34567');

  form.dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() => expect(page.querySelector('[role=alert]').textContent.trim()).toBe('Please attach your receipt.'));
  expect(fetch).toHaveBeenCalledOnce();

  Object.defineProperty(form.querySelector('[name=receipt]'), 'files', { value: [new File(['x'], 'receipt.pdf')] });
  answer({ error: 'Another Acode account has already used this order.' }, false);
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() => expect(page.querySelector('[role=alert]').textContent).toContain('Another Acode account'));
  answer({ request: { ...request, status: 'pending' } });
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() => expect(page.querySelector('form')).toBeNull());
  expect(page.textContent).toContain('waiting for a review');
});

it('shows a waiting request, which can be withdrawn', async () => {
  const page = await openPage({ ...request, status: 'pending' });
  expect(page.querySelector('form')).toBeNull();
  expect(page.textContent).toContain(request.orderId);
  answer({ request: null });
  buttonNamed(page, 'Withdraw request').click();
  await vi.waitFor(() => expect(page.querySelector('form')).not.toBeNull());
  expect(fetch.mock.lastCall[1].method).toBe('DELETE');
});

it('shows why a request was rejected above the form, and no form once the account has Pro', async () => {
  const page = await openPage({ ...request, status: 'rejected', reason: 'The receipt is of another order' });
  expect(page.querySelector('.notice').textContent).toContain('The receipt is of another order');
  expect(page.querySelector('.notice').textContent).toContain('We couldn’t link');
  expect(page.querySelector('form')).not.toBeNull();
  const removed = await openPage({ ...request, status: 'removed', reason: 'Refunded' });
  expect(removed.querySelector('.notice').textContent).toBe(`Order ${request.orderId} is no longer linked to your account. Refunded`);
  user.acode_pro = 1;
  expect((await openPage({ ...request, status: 'approved' })).querySelector('form')).toBeNull();
  // The app linked another purchase meanwhile.
  expect(buttonNamed(await openPage({ ...request, status: 'pending' }), 'Withdraw request')).toBeDefined();
});

describe('admin tab', () => {
  const row = {
    id: 7,
    user_id: 50,
    user_name: 'Ann <b>',
    user_email: 'ann@example.com',
    store: 'app_store',
    order_id: 'MK5L2XWXYZ',
    purchased_at: '2026-12-01T10:00:00.000Z',
    created_at: '2026-12-02 10:00:00',
    receipt_type: 'image/webp',
  };

  async function openTab(status, rows = [{ ...row, status }]) {
    const onCount = vi.fn();
    answer({ requests: rows, pending: 3 });
    const root = ProLinks({ onCount, signal: new AbortController().signal });
    document.body.replaceChildren(root);
    await vi.waitFor(() => expect(onCount).toHaveBeenCalledWith(3));
    return root;
  }

  it('shows what is needed to decide, and approves after a confirmation', async () => {
    const root = await openTab('pending');
    expect(root.querySelector('h3').textContent).toBe('Ann <b>');
    expect(root.textContent).toContain('MK5L2XWXYZ');
    expect(root.querySelector('a[target=_blank]').getAttribute('href')).toBe('/api/admin/pro-links/7/receipt');
    answer({ status: 'approved' });
    answer({ requests: [], pending: 0 });
    buttonNamed(root, 'Approve').click();
    await vi.waitFor(() => expect(root.textContent).toContain('No requests are waiting'));
    const [url, options] = fetch.mock.calls[1];
    expect([url, options.method, options.body]).toEqual(['/api/admin/pro-links/7', 'PUT', '{"status":"approved"}']);
  });

  it('rejects only with a reason, and can take Pro away again', async () => {
    const root = await openTab('approved');
    expect(buttonNamed(root, 'Approve')).toBeUndefined();
    prompt.mockResolvedValueOnce(null);
    buttonNamed(root, 'Remove Pro').click();
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledOnce();
    prompt.mockResolvedValueOnce('Refunded');
    answer({ error: 'This request was withdrawn.' }, false);
    answer({ requests: [], pending: 0 });
    buttonNamed(root, 'Remove Pro').click();
    await vi.waitFor(() => expect(alert).toHaveBeenCalledWith('ERROR', 'This request was withdrawn.'));
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ status: 'removed', reason: 'Refunded' });
  });

  it('searches from the first page on', async () => {
    const root = await openTab('pending');
    answer({ requests: [], pages: 0, pending: 3 });
    const input = root.querySelector('input[type=search]');
    input.value = ' ann@example.com ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(root.textContent).toContain('Nothing found'));
    expect(fetch.mock.lastCall[0]).toBe('/api/admin/pro-links?status=pending&search=ann%40example.com&page=1');
  });

  it('never shows an outdated list after an error', async () => {
    const root = await openTab('pending');
    answer({ error: 'Unavailable' }, false);
    buttonNamed(root, 'Linked').click();
    await vi.waitFor(() => expect(root.querySelector('.notice').textContent).toBe('Unavailable'));
    expect(root.querySelector('.panel')).toBeNull();
  });
});
