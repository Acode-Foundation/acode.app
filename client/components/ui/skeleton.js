/**
 * Placeholders with the shape of what is loading, so that a page keeps its layout when the content arrives.
 * Plain elements, styled by style.scss. Screen readers get "Loading…" once per group instead of the shapes.
 */

/**
 * @typedef {object} BoardShape
 * @property {number} [cards] Cards with a number
 * @property {boolean} [note] Whether these cards have a line below their number
 * @property {boolean} [text] Whether the charts and lists have a line below their title
 * @property {number} [charts] Wide panels with a chart
 * @property {number} [chartPanels] Panels with a small chart
 * @property {number | number[]} [panels] Panels with a list, or the rows of each
 */

/** The boards that load, from top to bottom. The page skeleton and the page itself use the same ones. */
export const BOARDS = {
  dashboard: [
    { cards: 6 },
    { charts: 2, text: true },
    { cards: 12 },
    { charts: 2, text: true },
    { panels: [8, 8, 10], text: true },
    { chartPanels: 1, text: true },
    { panels: [4, 3, 3, 6, 6, 5], text: true },
  ],
  traffic: [{ cards: 6 }, { chartPanels: 5 }, { panels: 1 }],
  revenue: [{ cards: 6 }, { charts: 2, text: true }, { panels: [2, 3, 3, 4], text: true }],
  payments: { cards: 7 },
  holds: { cards: 3, note: false },
  subscriptions: [{ cards: 7 }, { charts: 3 }, { panels: [3, 2] }],
  sponsors: { cards: 8 },
  plugins: { cards: 8 },
  updates: { cards: 3, note: false },
  modes: { cards: 4 },
  users: [{ cards: 6 }, { charts: 1, text: true }],
  verification: { cards: 4, note: false },
  health: [{ cards: 6 }, { charts: 1, text: true }, { panels: [4, 11, 6, 3], text: true }, { charts: 1, text: true }],
  cron: { cards: 4 },
  backups: [{ cards: 6 }, { charts: 2, text: true }, { panels: [4, 8], text: true }],
  sync: [{ cards: 4 }, { charts: 2, text: true }, { panels: [8, 5, 5], text: true }],
  profile: [{ cards: 4 }, { charts: 2 }, { panels: [10, 10] }],
};

/** The items of a board (see board.js), with the same elements as the real ones. @param {BoardShape | BoardShape[]} shapes */
export function skeletonItems(shapes) {
  const items = [shapes]
    .flat()
    .flatMap(({ cards = 0, note = true, charts = 0, chartPanels = 0, panels = 0, text = false }) => [
      ...repeat(cards, () => card(note)),
      ...repeat(charts, () => chart('panel board-wide', text)),
      ...repeat(chartPanels, () => chart('panel', text)),
      ...(Array.isArray(panels) ? panels : repeat(panels, () => 6)).map((rows) => shape('panel', heading(text), list(rows))),
    ]);
  items[0]?.prepend(loadingText());
  return items;
}

const card = (note) =>
  shape(
    'card',
    group('span', 'card-header', skeletonText('Total users', 'title'), element('span', 'card-icon')),
    group('span', 'content card-values', skeletonText('4.4K', 'primary-value'), ...(note ? [skeletonText('36 today', 'secondary-currency')] : [])),
  );
const chart = (className, text) => shape(className, heading(text), group('div', 'chart-container', element('span', 'skeleton-chart')));
const heading = (text) =>
  group(
    'div',
    'panel-heading',
    group(
      'div',
      '',
      group('h3', '', skeletonText('Downloads per day')),
      ...(text ? [group('p', '', skeletonText('Plugins of all developers'))] : []),
    ),
  );
const list = (rows) =>
  group(
    'ul',
    'bar-list',
    ...repeat(rows, (index) =>
      group(
        'li',
        '',
        group('span', 'bar-list-name', skeletonText('Name of the plugin'.slice(index % 7))),
        skeletonText('250'),
        group('span', 'share'),
      ),
    ),
  );

/** Rows of a table. @param {{ columns: number, rows?: number }} size */
export function skeletonRows({ columns, rows = 10 }) {
  return repeat(rows, (row) => {
    const tr = element('tr', 'skeleton-row');
    tr.append(
      ...repeat(columns, (column) => {
        const td = element('td');
        if (!row && !column) td.append(loadingText());
        td.append(line(`${45 + ((row * 3 + column * 7) % 5) * 10}%`));
        return td;
      }),
    );
    return tr;
  });
}

/** Panels below each other, such as reviews, updates or promotions. `silent` if something else announces it. */
export function skeletonPanels(count = 3, { silent = false } = {}) {
  const list = shape('panel-list', ...repeat(count, () => shape('panel', line('30%', 14), line('85%'), line('60%'))));
  if (!silent) list.prepend(loadingText());
  return list;
}

/** A list of plugins, in the grid and with the size of their cards. */
export function skeletonPlugins(count = 9) {
  const grid = shape(
    'skeleton-plugins',
    ...repeat(count, () =>
      shape(
        'skeleton-block',
        skeletonText('Updated 4 months ago'),
        element('span', 'skeleton-picture'),
        skeletonText('Name of it', 'skeleton-title'),
        skeletonText('Free  v1.0.0'),
        skeletonText('44.3K  96%  12'),
      ),
    ),
  );
  grid.prepend(loadingText());
  return grid;
}

/** The place of a text: it is exactly as large as the text would be, in the style of its class. */
export function skeletonText(text, className = '') {
  const node = element('span', `${className} skeleton-text`.trim());
  node.textContent = text;
  node.setAttribute('aria-hidden', 'true');
  return node;
}

export function skeletonLine(width, height) {
  return line(width, height);
}

function line(width, height) {
  const node = element('span', 'skeleton-line');
  node.style.width = width;
  if (height) node.style.height = `${height}px`;
  node.setAttribute('aria-hidden', 'true');
  return node;
}

function shape(className, ...children) {
  const node = element('div', `${className} skeleton`);
  node.append(...children);
  return node;
}

export function loadingText(text = 'Loading…') {
  const status = element('span', 'visually-hidden');
  status.setAttribute('role', 'status');
  status.textContent = text;
  return status;
}

function group(tagName, className, ...children) {
  const node = element(tagName, className);
  node.append(...children);
  return node;
}

function element(tagName, className = '') {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  return node;
}

const repeat = (count, create) => Array.from({ length: count }, (_, index) => create(index));
