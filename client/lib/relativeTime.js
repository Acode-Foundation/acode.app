export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MONTH = (146097 / 4800) * DAY;

/** How long ago a date of the database was, which is in UTC but doesn't say so. @param {string} date */
export function since(date) {
  return fromNow(parseDate(date, { utc: true }));
}

/**
 * Such as "3 days ago", with the words and limits of Moment. The pages that everyone opens use this and `formatDate`
 * instead of it, because Moment is larger than the code of such a page.
 * @param {Date} date
 */
export function fromNow(date, now = Date.now()) {
  const time = now - date.getTime();
  if (Number.isNaN(time)) return 'Invalid date';
  const words = duration(Math.abs(time));
  return time < 0 ? `in ${words}` : `${words} ago`;
}

function duration(time) {
  const minutes = Math.round(time / MINUTE);
  const hours = Math.round(time / HOUR);
  const days = Math.round(time / DAY);
  const months = Math.round(time / MONTH);
  const years = Math.round(time / MONTH / 12);
  if (Math.round(time / 1000) < 45) return 'a few seconds';
  if (minutes <= 1) return 'a minute';
  if (minutes < 45) return `${minutes} minutes`;
  if (hours <= 1) return 'an hour';
  if (hours < 22) return `${hours} hours`;
  if (days <= 1) return 'a day';
  if (days < 26) return `${days} days`;
  if (months <= 1) return 'a month';
  if (months < 11) return `${months} months`;
  return years <= 1 ? 'a year' : `${years} years`;
}

/**
 * Reads `2026-03-05 10:20:30` and ISO dates in every browser.
 * @param {string | number | Date} date
 * @param {{ utc?: boolean }} [options] What a date without a time zone is in. The time of the device by default
 */
export function parseDate(date, { utc = false } = {}) {
  if (typeof date !== 'string') return new Date(date ?? Number.NaN);
  const [, day, time = '00:00:00', zone = utc ? 'Z' : ''] =
    /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d(?::\d\d(?:\.\d+)?)?))?(Z|[+-]\d\d:?\d\d)?$/.exec(date.trim()) || [];
  return new Date(day ? `${day}T${time}${zone}` : Number.NaN);
}

/** `05 Mar 2026`, or `05 March 2026` with `long`. @param {string | number | Date} date */
export function formatDate(date, { long = false } = {}) {
  const parsed = parseDate(date);
  if (Number.isNaN(parsed.getTime())) return 'Invalid date';
  const month = MONTHS[parsed.getMonth()];
  return `${String(parsed.getDate()).padStart(2, '0')} ${long ? month : month.slice(0, 3)} ${parsed.getFullYear()}`;
}
