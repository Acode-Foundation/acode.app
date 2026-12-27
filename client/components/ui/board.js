import Chart from 'chart.js/auto';
import { Notice, Panel } from '.';
import { drawChart } from './charts';
import masonry from './masonry';
import { skeletonItems } from './skeleton';

/**
 * Cards, charts and lists in a masonry layout. An item has an `id` and either a `node`, or a `chart`:
 * `{ title, config, text?, size?: 'small' | 'tall', controls?, note?, tab?, href? }`, where `config` returns the Chart.js configuration for
 * the part that is shown (see `drawChart`).
 * `wide` items get more room. Updating keeps the charts, so an update doesn't close a tooltip.
 * @param {object} options
 * @param {AbortSignal} options.signal
 * @param {object} [options.layout] See `DEFAULTS` in packing.js
 * @param {import('./skeleton').BoardShape} [options.skeleton] What to show until the first update
 */
export default function createBoard({ signal, layout, skeleton = { cards: 4 } }) {
  const root = <div className='board'>{skeletonItems(skeleton)}</div>;
  const charts = new Map();
  masonry(root, signal, layout);
  signal.addEventListener(
    'abort',
    () => {
      for (const { canvas } of charts.values()) Chart.getChart(canvas)?.destroy();
    },
    { once: true },
  );
  return { root, update, redraw, showError };

  /** Takes the place of everything on the board, until the next update. */
  function showError(text) {
    root.replaceChildren(<Notice className='board-wide' tone='bad' role='alert' text={text} />);
  }

  function update(items) {
    const ids = new Set(items.map(({ id }) => id));
    for (const node of [...root.children]) if (!ids.has(node.dataset.item)) node.remove();
    let previous = null;
    for (const item of items) {
      const shown = [...root.children].find((node) => node.dataset.item === item.id);
      let node = shown;
      if (!shown) {
        node = createItem(item);
        if (previous) previous.after(node);
        else root.prepend(node);
      } else if (!item.chart) {
        node = replace(shown, createItem(item));
      }
      previous = node;
      if (!item.chart) continue;
      charts.get(item.id).config = item.chart.config;
      redraw(item.id);
    }
  }

  function redraw(id) {
    const { canvas, config, title } = charts.get(id);
    drawChart(canvas, config, title);
  }

  function createItem({ id, node, chart, wide }) {
    const element = chart ? createChart(id, chart) : node;
    element.dataset.item = id;
    if (wide) element.classList.add('board-wide');
    return element;
  }

  function createChart(id, { title, text, size, controls, note, tab, href }) {
    const canvas = <canvas role='img' aria-label={title} />;
    charts.set(id, { canvas, title });
    return (
      <Panel title={title} text={text} tab={tab} href={href} controls={controls}>
        <div className={`chart-container${size ? ` chart-container--${size}` : ''}`}>{canvas}</div>
        {note && <p className='panel-note'>{note}</p>}
      </Panel>
    );
  }
}

/** Keeps an unchanged item, and the focus of one that did change. Returns the node on the page. */
function replace(shown, node) {
  // Its place in the layout.
  const place = shown.getAttribute('style');
  if (place) node.setAttribute('style', place);
  if (shown.isEqualNode(node) && !node.onclick) return shown;
  const focused = shown === document.activeElement;
  shown.replaceWith(node);
  if (focused) node.focus({ preventScroll: true });
  return node;
}

/**
 * Names with their share of the largest value.
 * @param {object} props
 * @param {string} [props.text] What is counted, below the title
 * @param {{ name: string, value: number, text: string, note?: string, href?: string, image?: string }[]} props.rows
 */
export function barList({ title, text: about, rows, tab, note }) {
  const most = Math.max(...rows.map(({ value }) => value), 1);
  return (
    <Panel title={title} text={about} tab={tab}>
      <ul className='bar-list'>
        {rows.map(({ name, value, text, note: detail, href, image }) => (
          <li>
            {image && <img src={image} alt='' width='24' height='24' loading='lazy' />}
            <span className='bar-list-name'>{href ? <a href={href}>{name}</a> : name}</span>
            <span className='bar-list-value'>
              {text}
              {detail && <small>{detail}</small>}
            </span>
            <span className='share' aria-hidden='true'>
              {value > 0 && <span style={{ width: `${(value / most) * 100}%` }} />}
            </span>
          </li>
        ))}
        {!rows.length && <li className='empty-cell'>No data yet</li>}
      </ul>
      {note && <p className='panel-note'>{note}</p>}
    </Panel>
  );
}

/** The latest events, newest first. */
export function feed({ title, text: about, rows, tab, empty }) {
  return (
    <Panel title={title} text={about} tab={tab}>
      <ul className='feed'>
        {rows.map(({ name, href, text, time, icon }) => (
          <li>
            <a href={href}>{name}</a>
            <time>{time}</time>
            {text && (
              <span>
                {icon && <i className={`icon ${icon.name}`} role='img' aria-label={icon.label} data-tone={icon.tone} />}
                {text}
              </span>
            )}
          </li>
        ))}
        {!rows.length && <li className='empty-cell'>{empty}</li>}
      </ul>
    </Panel>
  );
}

/** Rows of a bar list from `{ name, count }`. */
export function countRows(rows) {
  const total = rows.reduce((all, { count }) => all + count, 0) || 1;
  return rows.map(({ name, count }) => ({
    name,
    value: count,
    text: count.toLocaleString(),
    note: `${((count / total) * 100).toFixed(count / total < 0.01 ? 1 : 0)}%`,
  }));
}

/** Rows of a bar list from plugins with a `count`. */
export function pluginRows(plugins, format = (plugin) => plugin.count.toLocaleString(), value = 'count') {
  return plugins.map((plugin) => ({
    name: plugin.name,
    href: `/plugin/${plugin.id}`,
    image: `/plugin-icon/${encodeURIComponent(plugin.id)}`,
    value: plugin[value],
    text: format(plugin),
  }));
}
