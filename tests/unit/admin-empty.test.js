// @vitest-environment jsdom
import { emptyState, markEmptyChart } from '../../client/components/ui/empty';

it('explains an empty list', () => {
  const box = emptyState({ tagName: 'li', icon: 'verified', title: 'Nothing here', text: 'Items appear here.' });
  expect(box.tagName).toBe('LI');
  expect(box.textContent).toBe('Nothing hereItems appear here.');
});

it('marks a chart without data until it has some', () => {
  const canvas = document.createElement('canvas');
  const container = document.createElement('div');
  container.append(canvas);
  const chart = (...rows) => ({ type: 'line', data: { datasets: rows.map((data) => ({ data })) } });
  for (const config of [chart(), chart([]), chart([0, null], [0])]) {
    markEmptyChart(canvas, config);
    expect(container.dataset.empty).toBe('line');
  }
  markEmptyChart(canvas, chart([0], [null, 2]));
  expect(container.dataset.empty).toBeUndefined();
});
