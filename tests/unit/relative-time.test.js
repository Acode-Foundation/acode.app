import fs from 'node:fs';
import path from 'node:path';
import moment from 'moment';
import { formatDate, fromNow, parseDate, since } from '../../client/lib/relativeTime';

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const NOW = Date.parse('2026-12-27T12:00:00Z');

it('says the same as Moment', () => {
  const minutes = [0, 0.5, 0.75, 1, 1.4, 1.6, 2, 44, 45, 50, 89, 91, 120, 60 * 21, 60 * 22, 60 * 30, 60 * 40];
  const times = [...minutes.map((time) => time * MINUTE), ...[2, 9, 25, 26, 40, 50, 100, 200, 330, 400, 700, 1500, 4000].map((time) => time * DAY)];
  for (const time of times)
    for (const date of [NOW - time - 1, NOW + time + 1]) expect(fromNow(new Date(date), NOW), `${time}`).toBe(moment(date).from(NOW));
});

it('takes dates of the database for UTC', () => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  expect(since('2026-12-27 09:00:00')).toBe('3 hours ago');
  expect(since('2026-12-27T09:00:00.000Z')).toBe('3 hours ago');
  expect(since('2026-12-27')).toBe('12 hours ago');
  expect(parseDate('2026-12-27 09:00:00', { utc: true }).toISOString()).toBe('2026-12-27T09:00:00.000Z');
  vi.restoreAllMocks();
});

it('formats dates like Moment', () => {
  for (const date of ['2026-03-05 10:20:30', '2026-09-30', '2026-12-31T23:59:59', '2026-06-01T10:00:00Z']) {
    expect(formatDate(date)).toBe(moment(date).format('DD MMM YYYY'));
    expect(formatDate(date, { long: true })).toBe(moment(date).format('DD MMMM YYYY'));
  }
});

it.each([null, undefined, '', 'yesterday', '2026-13-45'])('marks %s as invalid', (date) => {
  expect(formatDate(date)).toBe('Invalid date');
  expect(since(date)).toBe('Invalid date');
});

/** The packages that a page loads at once, also through its components. */
function packages(file, seen = new Set(), found = new Set()) {
  if (seen.has(file)) return found;
  seen.add(file);
  for (const [, name] of fs.readFileSync(file, 'utf8').matchAll(/^(?:import|export) (?:[^;]*? from )?'([^']+)';/gm)) {
    const base = name.startsWith('.') ? path.resolve(path.dirname(file), name) : path.resolve('client', name);
    const source = [base, `${base}.js`, path.join(base, 'index.js')].find((option) => fs.statSync(option, { throwIfNoEntry: false })?.isFile());
    if (!source) found.add(name);
    else if (source.endsWith('.js')) packages(source, seen, found);
  }
  return found;
}

it.each(['main.js', 'pages/home/index.js', 'pages/plugins/index.js', 'pages/plugin/index.js', 'pages/FAQs/index.js'])(
  '%s loads without Moment',
  (file) => {
    const found = [...packages(path.resolve('client', file))];
    expect(found.some((name) => name.startsWith('html-tag-js'))).toBe(true);
    expect(found.filter((name) => name.startsWith('moment'))).toEqual([]);
  },
);
