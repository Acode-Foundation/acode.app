// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import { Badge, Button, createPagination, Disclosure, Facts, IconButton, Legend, Notice, Panel, Toggle, Toolbar } from '../../client/pages/admin/ui';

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
  const facts = Facts({ boxed: true, items: [{ name: 'Open', value: 0, tone: 'warning', hint: 'Now' }] });
  expect(facts.querySelector('dd').textContent).toBe('0');
  expect(facts.firstElementChild.title).toBe('Now');
  expect(facts.firstElementChild.dataset.tone).toBe('warning');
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

it('keeps the tabs on the shared components', () => {
  const folder = 'client/pages/admin';
  for (const file of fs.readdirSync(folder).filter((name) => name.endsWith('.js') && !['ui.js', 'segments.js', 'card.js'].includes(name))) {
    const source = fs.readFileSync(`${folder}/${file}`, 'utf8');
    // The navigation, table headers, chips and country names are the only buttons of their own.
    const own = [...source.matchAll(/<button\b[^>]*?className=['"{]+([\w-]+)/g)].map(([, name]) => name);
    expect({ file, own: own.filter((name) => !['traffic-country', 'icon'].includes(name)) }).toEqual({ file, own: [] });
    expect(source).not.toMatch(/chart-card|dashboard-grid|<details|className='pagination'|status-badge status-/);
  }
});

it('draws the bars of a list, with the part that is styled inside', () => {
  const { code } = transformSync(fs.readFileSync('client/pages/admin/board.js', 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  });
  const module = { exports: {} };
  const require = (name) => (name === './ui' ? { Notice, Panel } : {});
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
