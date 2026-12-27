import { growthConfig } from 'components/ui/charts';
import Segments from 'components/ui/segments';

const METRICS = [
  ['count', 'New'],
  ['total', 'Total'],
];

/**
 * A board item with new or total users. Zooming out turns days into weeks, months and years.
 * @param {object} options
 * @param {() => { redraw: (id: string) => void }} options.board
 * @param {number} options.days Shown at first
 * @param {string} [options.tab] Opened by the title
 * @returns {(growth: { start: string, before: number, counts: number[] }) => object} Creates the item from the latest numbers
 */
export default function createUserGrowth({ board, days, tab }) {
  const id = 'growth';
  let metric = 'count';
  let growth;
  const controls = (
    <Segments
      label='New or total users'
      options={METRICS}
      value={metric}
      onChange={(value) => {
        metric = value;
        board().redraw(id);
      }}
    />
  );
  return (latest) => {
    growth = latest;
    const config = (view) => growthConfig(growth, metric, { days, view });
    return { id, wide: true, chart: { title: 'User growth', text: 'People who created an Acode account', tab, controls, config } };
  };
}
