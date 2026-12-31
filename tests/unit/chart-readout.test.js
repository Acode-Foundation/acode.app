// @vitest-environment jsdom
let dock;
let box;
let canvas;
let phone;

beforeEach(async () => {
  phone = true;
  vi.stubGlobal('matchMedia', () => ({ matches: phone, addEventListener() {} }));
  vi.resetModules();
  ({ dock } = await import('../../client/components/ui/chartReadout'));
  box = document.createElement('div');
  canvas = document.createElement('canvas');
  box.append(canvas);
  document.body.append(box);
});
afterEach(() => {
  box.remove();
  vi.unstubAllGlobals();
});

const sum = (value) => `₹${value}`;
const config = (...rows) => ({
  data: { datasets: rows.map((data, index) => ({ label: `Series ${index + 1}`, data, backgroundColor: '#3987e5' })) },
  options: { plugins: { tooltip: { callbacks: {} }, legend: { position: 'bottom' } } },
});
const text = (selector) => box.querySelector(selector)?.textContent;

it('shows the total of what is visible above the plot, and each series below it', () => {
  const chart = config([1, 2, 3], [10, 20, 30]);
  dock(canvas, chart, { range: '2 Dec – 3 Dec', first: 1, last: 2, sum });
  expect(text('.chart-readout')).toBe('₹552 Dec – 3 Dec');
  expect([...box.querySelectorAll('.chart-readout-series')].map((item) => item.textContent)).toEqual(['Series 1₹5', 'Series 2₹50']);
  expect(chart.options.plugins.legend).toEqual({ display: false });
  expect(chart.options.plugins.tooltip.enabled).toBe(false);
});

it('shows a tapped point until something else is touched', () => {
  const chart = config([1, 2], [10, 20]);
  dock(canvas, chart, { range: 'All', first: 0, last: 1, sum });
  let active = [{}];
  const tooltip = {
    title: ['3 Dec'],
    body: [{ lines: ['Series 2: ₹20'] }],
    footer: ['Total: ₹20'],
    dataPoints: [{ datasetIndex: 1, dataset: chart.data.datasets[1] }],
  };
  const update = () => chart.options.plugins.tooltip.external({ tooltip, chart: { getActiveElements: () => active } });
  update();
  expect(text('.chart-readout')).toBe('₹203 Dec');
  expect([...box.querySelectorAll('.chart-readout-series strong')].map((item) => item.textContent)).toEqual(['—', '₹20']);
  const left = vi.fn(() => {
    active = [];
    update();
  });
  canvas.addEventListener('mouseout', left);
  canvas.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  expect(left).not.toHaveBeenCalled();
  document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  expect(left).toHaveBeenCalledOnce();
  expect(text('.chart-readout')).toBe('₹33All');
});

it('leaves the tooltip and the legend in the chart on wide screens', () => {
  dock(canvas, config([1], [2]), { range: 'All', first: 0, last: 0, sum });
  phone = false;
  const chart = config([1], [2]);
  dock(canvas, chart, { range: 'All', first: 0, last: 0, sum });
  expect(box.querySelector('.chart-readout, .chart-readout-legend')).toBeNull();
  expect(chart.options.plugins.legend).toEqual({ position: 'bottom' });
});

it('gives up the point of a finger that scrolled the page, but not of a tap', () => {
  dock(canvas, config([1, 2]), { range: 'All', first: 0, last: 1, sum });
  dock(canvas, config([1, 2]), { range: 'All', first: 0, last: 1, sum });
  const left = vi.fn();
  canvas.addEventListener('mouseout', left);
  const lift = () => canvas.dispatchEvent(Object.assign(new Event('touchend', { bubbles: true }), { touches: [] }));
  lift();
  expect(left).not.toHaveBeenCalled();
  canvas.dispatchEvent(new Event('pointercancel', { bubbles: true }));
  lift();
  lift();
  expect(left).toHaveBeenCalledOnce();
});
