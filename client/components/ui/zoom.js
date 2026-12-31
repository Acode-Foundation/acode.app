/**
 * The part of a chart that is shown, without touching the page (see chartZoom.js). A view is `{ from, to }`, the index of
 * its first point and the index after its last one. Fractions are kept, so that slow gestures add up.
 */

/** Fewer points than this say nothing about a trend. */
const LEAST = 5;

const least = (size) => Math.min(LEAST, size);

/** @returns {{ from: number, to: number }} The last `count` points */
export function lastPoints(size, count = size) {
  const span = Math.min(Math.max(count, least(size)), size);
  return { from: size - span, to: size };
}

/** Moves a view that reaches over the edge back, without changing how much it shows. */
export function clampView({ from, to }, size) {
  const span = Math.min(Math.max(to - from, least(size)), size);
  const start = Math.min(Math.max(from, 0), size - span);
  return { from: start, to: start + span };
}

/**
 * @param {number} factor Below 1 zooms in
 * @param {number} anchor The part of the view that stays in place, from 0 (left) to 1 (right)
 */
export function zoomView({ from, to }, size, factor, anchor = 1) {
  const span = Math.min(Math.max((to - from) * factor, least(size)), size);
  const point = from + (to - from) * anchor;
  return clampView({ from: point - span * anchor, to: point + span * (1 - anchor) }, size);
}

export function panView({ from, to }, size, points) {
  return clampView({ from: from + points, to: to + points }, size);
}

/** The whole points of a view. */
export function visiblePoints({ from, to }, size) {
  const first = Math.min(Math.max(Math.round(from), 0), size - least(size));
  return { first, last: Math.max(first, Math.min(Math.round(to), size) - 1) };
}

const DAY = 86400000;
const iso = (time) => new Date(time).toISOString().slice(0, 10);

/** Days, weeks, months or years: as many as fit well in a chart of this many days. */
export function periodFor(days) {
  if (days <= 62) return 'day';
  if (days <= 366) return 'week';
  return days <= 366 * 8 ? 'month' : 'year';
}

const PERIOD_STARTS = {
  day: (date) => date.getTime(),
  // Weeks start on Monday.
  week: (date) => date.getTime() - ((date.getUTCDay() + 6) % 7) * DAY,
  month: (date) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
  year: (date) => Date.UTC(date.getUTCFullYear(), 0, 1),
};

/**
 * Groups the visible days. The first and last period are always complete, so that the chart doesn't seem to rise or fall there.
 * @param {{ start: string, before: number, counts: number[] }} growth New accounts per day
 * @param {{ first: number, last: number }} visible Indexes in `counts`
 * @returns {{ period: string, running: boolean, points: { start: string, count: number, total: number }[] }}
 */
export function groupDays({ start, before, counts }, { first, last }) {
  const period = periodFor(last - first + 1);
  const origin = Date.parse(start);
  const startOf = (index) => PERIOD_STARTS[period](new Date(origin + index * DAY));
  const from = Math.max(0, Math.round((startOf(first) - origin) / DAY));
  let total = before;
  for (let index = 0; index < from; index++) total += counts[index];
  const points = [];
  // The last period is complete too, as far as there are numbers.
  let end = last;
  while (end + 1 < counts.length && startOf(end + 1) === startOf(last)) end++;
  for (let index = from; index <= end; index++) {
    const name = iso(startOf(index));
    if (points.at(-1)?.start !== name) points.push({ start: name, count: 0, total });
    total += counts[index];
    const point = points.at(-1);
    point.count += counts[index];
    point.total = total;
  }
  return { period, points, running: end === counts.length - 1 };
}
