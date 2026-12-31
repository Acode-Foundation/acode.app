/**
 * The numbers of a chart on touch screens and phones, where a tooltip would cover half of it: a line above the plot, and
 * below it the names of the series with their values. They are of the point that was tapped, or of all that is shown.
 */

const DOCKED = '(max-width: 700px), (pointer: coarse)';
/** What charts leave free for the line and for a row of names. Same sizes as in style.scss. */
const LINE = 28;
const LEGEND_ROW = 40;
const readouts = new WeakMap();
/** Chart.js forgets the point when the axis or the names are touched, and then it no longer follows new numbers. */
const KEEP_POINT = {
  id: 'keepPoint',
  beforeEvent(chart, args) {
    const { event, inChartArea, replay } = args;
    if (inChartArea || event.type === 'mouseout') return true;
    if (!replay) return false;
    // An axis that got wider can cover the place that was tapped.
    const { left, right, top, bottom } = chart.chartArea;
    event.x = Math.min(Math.max(event.x, left), right);
    event.y = Math.min(Math.max(event.y, top), bottom);
    args.inChartArea = true;
    return true;
  },
};
/** Marks the touch on a canvas as one that chooses no point. */
const passes = new WeakMap();
/** The canvas on which a point is chosen. */
let chosen = null;

/** Without hovering, a point stays chosen until something else is touched. */
document.addEventListener(
  'pointerdown',
  ({ target }) => {
    if (!chosen || chosen.parentElement?.contains(target)) return;
    // Chart.js gives up the point as if the pointer had left.
    chosen.dispatchEvent(new MouseEvent('mouseout'));
    chosen = null;
  },
  { passive: true, capture: true },
);

export const isDocked = () => Boolean(window.matchMedia?.(DOCKED).matches);

/** @param {() => void} listener Called when the numbers go elsewhere, such as after turning the phone */
export function onDockChange(listener) {
  window.matchMedia?.(DOCKED).addEventListener?.('change', listener);
}

/**
 * A finger that scrolled the page over a chart, moved it or pinched it didn't choose a point, so it is given up when the
 * finger is lifted. The browser cancels the pointer of one that scrolls.
 * @param {HTMLCanvasElement} canvas
 * @returns {() => void} Says that the present touch is such a one
 */
export function ignorePassingTouches(canvas) {
  if (passes.has(canvas)) return passes.get(canvas);
  let passing = false;
  const pass = () => {
    passing = true;
  };
  const box = canvas.parentElement;
  box.addEventListener('pointercancel', pass);
  for (const type of ['touchend', 'touchcancel']) {
    box.addEventListener(type, ({ touches }) => {
      if (!passing || touches?.length) return;
      passing = false;
      canvas.dispatchEvent(new MouseEvent('mouseout'));
    });
  }
  passes.set(canvas, pass);
  return pass;
}

/**
 * Moves the tooltip and the legend of a configuration out of the canvas.
 * @param {HTMLCanvasElement} canvas
 * @param {object} config Of Chart.js, is changed
 * @param {object} shown
 * @param {string} shown.range Names the part that is shown
 * @param {number} shown.first Index of its first point
 * @param {number} shown.last
 * @param {(value: number) => string} [shown.sum] Formats the total of all values, if they can be added up
 */
export function dock(canvas, config, shown) {
  const box = canvas.parentElement;
  const docked = isDocked();
  box.classList.toggle('chart-container--docked', docked);
  if (!docked) {
    remove(canvas);
    return;
  }
  ignorePassingTouches(canvas);
  const { options, data } = config;
  const { tooltip, legend } = options.plugins;
  const hasLegend = legend?.display !== false && data.datasets.length > 0;
  const columns = data.datasets.length === 3 ? 3 : 2;
  const rows = hasLegend ? Math.ceil(data.datasets.length / columns) : 0;
  const readout = readouts.get(canvas) || createReadout(canvas);
  readout.legend.style.setProperty('--columns', columns);
  options.layout = { ...options.layout, padding: { top: LINE, bottom: rows * LEGEND_ROW } };
  // The point that was tapped is another one in a chart of another width, such as after turning the phone.
  options.onResize = (_chart, { width }) => {
    if (readout.width && readout.width !== width && chosen === canvas) canvas.dispatchEvent(new MouseEvent('mouseout'));
    readout.width = width;
  };
  config.plugins = [...(config.plugins || []), KEEP_POINT];
  options.plugins.legend = { display: false };
  options.plugins.tooltip = {
    ...tooltip,
    // A series without a value is shown with a zero.
    filter: undefined,
    enabled: false,
    external: ({ tooltip: { title, body, footer, dataPoints }, chart }) => {
      const active = chart.getActiveElements().length > 0;
      if (active) chosen = canvas;
      else if (chosen === canvas) chosen = null;
      if (!active || !dataPoints?.length) {
        show(readout, data.datasets, hasLegend, summary(config, shown));
        return;
      }
      const values = data.datasets.map(() => '—');
      for (const [index, { datasetIndex, dataset }] of dataPoints.entries()) {
        values[datasetIndex] = withoutLabel(body[index].lines.join(' '), dataset.label);
      }
      show(readout, data.datasets, hasLegend, {
        title: title.join(' '),
        total: footer.map((text) => text.replace(/^Total: /, '')).join(' '),
        values,
      });
    },
  };
  if (chosen !== canvas) show(readout, data.datasets, hasLegend, summary(config, shown));
}

function summary({ data }, { range, first, last, sum }) {
  if (!sum) return { title: range, total: '', values: data.datasets.map(() => '') };
  const sums = data.datasets.map((dataset) => dataset.data.slice(first, last + 1).reduce((total, value) => total + (Number(value) || 0), 0));
  return { title: range, total: sum(sums.reduce((all, value) => all + value, 0)), values: sums.map((value) => sum(value)) };
}

const withoutLabel = (text, label) => (text.startsWith(`${label}: `) ? text.slice(label.length + 2) : text);

function show({ line, legend }, datasets, hasLegend, { title, total, values }) {
  const parts = [];
  if (hasLegend) {
    if (total) parts.push(element('strong', '', total));
  } else {
    for (const [index, value] of values.entries()) {
      if (!value) continue;
      const number = element('strong', '', value);
      if (values.length > 1) mark(number, datasets[index]);
      parts.push(number);
    }
  }
  // Last, because a long range is shortened where it doesn't fit, and a number never.
  line.replaceChildren(...parts, element('span', 'chart-readout-title', title));
  legend.hidden = !hasLegend;
  legend.replaceChildren(
    ...(hasLegend ? datasets : []).map((dataset, index) => {
      const item = element('span', 'chart-readout-series');
      item.append(mark(element('span', '', dataset.label), dataset), element('strong', '', values[index]));
      return item;
    }),
  );
}

/** The border of bars is the gap between them and the fill of a line is translucent, so only a plain color is the one of the series. */
function mark(node, { borderColor, backgroundColor }) {
  const color = [borderColor, backgroundColor].find((value) => /^#[\da-f]{6}$/i.test(value));
  node.classList.add('chart-readout-key');
  node.style.setProperty('--series-color', color);
  return node;
}

function createReadout(canvas) {
  // Screen readers get the name of the chart.
  const line = element('div', 'chart-readout');
  const legend = element('div', 'chart-readout-legend');
  for (const node of [line, legend]) node.setAttribute('aria-hidden', 'true');
  canvas.parentElement.append(line, legend);
  const readout = { line, legend };
  readouts.set(canvas, readout);
  return readout;
}

function remove(canvas) {
  const readout = readouts.get(canvas);
  if (!readout) return;
  readout.line.remove();
  readout.legend.remove();
  readouts.delete(canvas);
  if (chosen === canvas) chosen = null;
}

function element(tagName, className, text = '') {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}
