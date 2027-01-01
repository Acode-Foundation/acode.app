// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import {
  Badge,
  Button,
  createPagination,
  Disclosure,
  Facts,
  IconButton,
  Legend,
  Meter,
  Notice,
  Panel,
  Toggle,
  Toolbar,
} from '../../client/components/ui';

it('gives a panel its heading, controls, tone and content', () => {
  const control = document.createElement('button');
  const onsubmit = vi.fn();
  const panel = Panel(
    { tagName: 'form', title: 'Users', icon: 'person', text: 'All', controls: control, tone: 'bad', className: 'extra', onsubmit },
    ['content', false, null, [document.createElement('ul')]],
  );
  expect(panel.outerHTML).toContain('<form class="panel extra" data-tone="bad">');
  expect(panel.querySelector('h3').textContent).toBe('Users');
  expect(panel.querySelector('.panel-heading').lastElementChild).toBe(control);
  expect(panel.textContent).toBe('UsersAllcontent');
  expect(panel.lastElementChild.tagName).toBe('UL');
  expect(panel.onsubmit).toBe(onsubmit);
  expect(Panel({}, ['only']).outerHTML).toBe('<div class="panel">only</div>');
});

it('links a panel to the tab that it is about', () => {
  const link = Panel({ title: 'Users', tab: 'users' }).querySelector('h3 a');
  expect(link.getAttribute('href')).toBe('/admin?tab=users');
  expect(link.dataset.openTab).toBe('users');
});

it('treats every text as text', () => {
  const text = '<img src=x>';
  const nodes = [
    Panel({ title: text, text }, [text]),
    Button({ label: text }),
    Badge({ text }),
    Notice({ text }),
    Facts({ items: [{ name: text, value: text, note: text }] }),
    Facts({ rows: true, items: [{ name: text, value: text, note: text }] }),
    Disclosure({ summary: text }),
    Legend({ series: [{ label: text, color: '#fff' }] }),
    Toolbar({}, [text]),
  ];
  for (const node of nodes) {
    expect(node.querySelector('img')).toBeNull();
    expect(node.textContent).toContain(text);
  }
});

it('makes buttons that do not submit a form unless they are told to', () => {
  const onclick = vi.fn();
  const button = Button({ label: 'Save', icon: 'save', variant: 'primary', small: true, disabled: true, onclick, className: 'mine' });
  expect(button.className).toBe('ui-button ui-button--primary ui-button--small mine');
  expect([button.type, button.disabled, button.textContent]).toEqual(['button', true, 'Save']);
  expect(Button({ label: 'Save', type: 'submit' }).type).toBe('submit');
  const icon = IconButton({ icon: 'delete', label: 'Delete Ann', 'data-user-id': 5, onclick });
  icon.click();
  expect(onclick).toHaveBeenCalledOnce();
  expect([icon.type, icon.title, icon.getAttribute('aria-label'), icon.dataset.userId]).toEqual(['button', 'Delete Ann', 'Delete Ann', '5']);
});

it('makes a badge a button only if it opens a menu', () => {
  expect(Badge({ text: 'paid', tone: 'good' }).outerHTML).toBe('<span class="ui-badge" data-tone="good">Paid</span>');
  const menu = Badge({ text: 'none', menu: true, 'data-id': 1 });
  expect([menu.tagName, menu.type, menu.dataset.id, menu.textContent]).toEqual(['BUTTON', 'button', '1', 'None']);
  expect(menu.dataset.tone).toBeUndefined();
});

it('shows names with their values, also when a value is zero', () => {
  expect([Facts({ items: [] }).className, Facts({ rows: true, items: [] }).className]).toEqual(['facts', 'facts facts--rows']);
  const facts = Facts({ boxed: true, items: [{ name: 'Open', value: 0, tone: 'warning', hint: 'Now' }] });
  expect(facts.querySelector('dd').textContent).toBe('0');
  expect(facts.firstElementChild.title).toBe('Now');
  expect(facts.firstElementChild.dataset.tone).toBe('warning');
});

it('shows how much is used as a bar that never leaves its track', () => {
  const meter = Meter({ value: 41, max: 82, label: 'Disk space used', text: '41 GB used of 82 GB', tone: 'warning' });
  expect([
    meter.getAttribute('role'),
    meter.getAttribute('aria-label'),
    meter.getAttribute('aria-valuenow'),
    meter.getAttribute('aria-valuetext'),
  ]).toEqual(['meter', 'Disk space used', '50', '41 GB used of 82 GB']);
  expect([meter.dataset.tone, meter.firstElementChild.style.width]).toEqual(['warning', '50%']);
  expect(Meter({ value: 9, max: 3, label: 'Over' }).firstElementChild.style.width).toBe('100%');
  expect(Meter({ value: 1, max: 0, label: 'Unknown' }).firstElementChild.style.width).toBe('0%');
});

it('names a switch for screen readers', () => {
  const toggle = Toggle({ label: 'PayPal', disabled: true });
  expect([toggle.type, toggle.getAttribute('role'), toggle.getAttribute('aria-label'), toggle.disabled]).toEqual([
    'checkbox',
    'switch',
    'PayPal',
    true,
  ]);
});

it('goes through pages and stops at both ends', () => {
  const goTo = vi.fn();
  const { root, currentPage, totalPages, summary } = createPagination(goTo);
  const [previous, next] = root.querySelectorAll('button');
  expect([previous.disabled, next.disabled]).toEqual([true, true]);
  totalPages.value = 3;
  next.click();
  expect(goTo).toHaveBeenLastCalledWith(2);
  currentPage.value = 3;
  expect([previous.disabled, next.disabled]).toEqual([false, true]);
  previous.click();
  expect(goTo).toHaveBeenLastCalledWith(2);
  summary.textContent = 'Showing 21–30 of 30';
  expect(root.textContent).toBe('3 / 3Showing 21–30 of 30');
});

it('shows loaders instead of the arrows and keeps the rows while a page loads', () => {
  const goTo = vi.fn();
  const pagination = createPagination(goTo);
  const { root, currentPage, totalPages } = pagination;
  document.body.innerHTML = '<div><table><thead><tr><th></th><th></th></tr></thead><tbody><tr><td>First</td><td></td></tr></tbody></table></div>';
  const [list] = document.body.children;
  const body = list.querySelector('tbody');
  document.body.append(root);
  totalPages.value = 3;
  const [previous, next] = root.querySelectorAll('button');
  next.focus();
  next.click();
  pagination.start(2);
  expect([previous.disabled, next.disabled]).toEqual([true, true]);
  expect([root.getAttribute('aria-busy'), list.getAttribute('aria-busy')]).toEqual(['true', 'true']);
  expect(body.textContent).toBe('First');
  expect(currentPage.value).toBe(2);
  next.click();
  expect(goTo).toHaveBeenCalledOnce();

  // The last page stays when the next one fails, and can be tried again.
  pagination.fail('Failed to load');
  expect(currentPage.value).toBe(1);
  expect([previous.disabled, next.disabled]).toEqual([true, false]);
  expect([...body.rows].map(({ textContent }) => textContent)).toEqual(['First', 'Failed to load']);
  expect(body.querySelector('[role=alert]').colSpan).toBe(2);

  next.click();
  pagination.start(2);
  currentPage.value = 2;
  pagination.show(() => {
    body.innerHTML = '<tr><td>Second</td></tr>';
  });
  expect(root.hasAttribute('aria-busy') || list.hasAttribute('aria-busy')).toBe(false);
  expect([previous.disabled, next.disabled]).toEqual([false, false]);
  expect(document.activeElement).toBe(next);

  // The other button must not get the focus on the last page, or the next Enter would go back.
  next.click();
  pagination.start(3);
  currentPage.value = 3;
  pagination.show(() => {});
  expect([previous.disabled, next.disabled]).toEqual([false, true]);
  expect(document.activeElement).toBe(root.querySelector('.pagination-position'));
});

it('keeps the pager in place when the next page is shorter or longer', () => {
  document.body.innerHTML = '<div><table></table></div>';
  const [list] = document.body.children;
  const pagination = createPagination((page) => pagination.start(page, ''));
  document.body.append(pagination.root);
  let rows = 1000;
  // A list that starts 100px below the top of the page.
  const height = () => Math.max(rows, parseFloat(list.style.minHeight) || 0);
  Object.defineProperty(list, 'offsetHeight', { get: height });
  Object.defineProperty(list, 'clientHeight', { get: height });
  Object.defineProperty(list.firstElementChild, 'offsetHeight', { get: () => rows });
  const top = () => 100 + height() - window.scrollY;
  pagination.root.getBoundingClientRect = () => ({ top: top() });
  vi.stubGlobal('scrollY', 500);
  vi.stubGlobal('scrollBy', ({ top }) => vi.stubGlobal('scrollY', window.scrollY + top));
  pagination.totalPages.value = 9;
  const [previous, next] = pagination.root.querySelectorAll('button');
  const load = (button, nextRows) => {
    button.click();
    const { value } = pagination.currentPage;
    pagination.currentPage.value = value;
    pagination.show(() => {
      rows = nextRows;
    });
    return { top: top(), scrollY: window.scrollY, minHeight: list.style.minHeight };
  };
  pagination.start(1, '');
  pagination.show(() => {});
  expect(top()).toBe(600);
  expect(load(next, 700)).toEqual({ top: 600, scrollY: 200, minHeight: '' });
  expect(load(next, 300)).toEqual({ top: 600, scrollY: 0, minHeight: '500px' });
  expect(load(previous, 1000)).toEqual({ top: 600, scrollY: 500, minHeight: '' });

  // Neither the space nor the place is kept for another search, even if a button was used just before.
  list.style.minHeight = '500px';
  next.click();
  pagination.start(1, '&filter=pro');
  pagination.show(() => {
    rows = 200;
  });
  expect([list.style.minHeight, window.scrollY]).toEqual(['', 500]);
  vi.unstubAllGlobals();
});

it('keeps the tabs on the shared components', () => {
  const folder = 'client/pages/admin';
  for (const file of fs.readdirSync(folder).filter((name) => name.endsWith('.js'))) {
    const source = fs.readFileSync(`${folder}/${file}`, 'utf8');
    // The navigation, table headers, chips and country names are the only buttons of their own.
    const own = [...source.matchAll(/<button\b[^>]*?className=['"{]+([\w-]+)/g)].map(([, name]) => name);
    expect({ file, own: own.filter((name) => !['traffic-country', 'icon'].includes(name)) }).toEqual({ file, own: [] });
    expect(source).not.toMatch(/chart-card|dashboard-grid|<details|className='pagination'|status-badge status-/);
  }
});

it('draws the bars of a list, with the part that is styled inside', () => {
  const { code } = transformSync(fs.readFileSync('client/components/ui/board.js', 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  });
  const module = { exports: {} };
  const require = (name) => (name === '.' ? { Notice, Panel } : {});
  vm.runInNewContext(code, { module, exports: module.exports, require, tag, document });
  const list = module.exports.barList({
    title: 'Sales',
    rows: [
      { name: 'A', value: 10, text: '10' },
      { name: 'B', value: 5, text: '5' },
      { name: 'C', value: 0, text: '0' },
    ],
  });
  expect([...list.querySelectorAll('.share > span')].map((bar) => bar.style.width)).toEqual(['100%', '50%']);
});
