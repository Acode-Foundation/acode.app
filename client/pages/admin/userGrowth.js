import { growthConfig } from './charts';
import Segments from './segments';

const PERIODS = [
  ['day', 'Days'],
  ['week', 'Weeks'],
  ['month', 'Months'],
  ['year', 'Years'],
];
const METRICS = [
  ['count', 'New'],
  ['total', 'Total'],
];

/**
 * A board item with new or total users per day, week, month or year.
 * @param {object} options
 * @param {() => { redraw: (id: string) => void }} options.board
 * @param {'day' | 'week' | 'month' | 'year'} options.period Selected at first
 * @param {string} [options.tab] Opened by the title
 * @returns {(growth: Record<string, object[]>) => object} Creates the item from the latest numbers
 */
export default function createUserGrowth({ board, period, tab }) {
  const id = 'growth';
  let metric = 'count';
  let growth;
  const controls = (
    <div className='board-controls'>
      <Segments
        label='New or total users'
        options={METRICS}
        value={metric}
        onChange={(value) => {
          metric = value;
          board().redraw(id);
        }}
      />
      <Segments
        label='Period'
        options={PERIODS}
        value={period}
        onChange={(value) => {
          period = value;
          board().redraw(id);
        }}
      />
    </div>
  );
  return (latest) => {
    growth = latest;
    return { id, wide: true, chart: { title: 'User growth', tab, controls, config: () => growthConfig(growth[period], period, metric) } };
  };
}
