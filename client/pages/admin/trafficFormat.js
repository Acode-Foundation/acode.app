const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

function round(number) {
  return number.toLocaleString(undefined, { maximumFractionDigits: number < 10 ? 1 : 0 });
}

export function formatBytes(bytes) {
  let amount = Number(bytes) || 0;
  let unit = 0;
  while (amount >= 1000 && unit < UNITS.length - 1) {
    amount /= 1000;
    unit += 1;
  }
  return `${round(amount)} ${UNITS[unit]}`;
}

/** @param {number} ms */
export function formatDuration(ms) {
  if (ms < 1000) return `${round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${round(seconds)} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

export function formatRate(rate) {
  const number = Number(rate) || 0;
  // A few errors in an hour are far below one per minute, but not zero.
  const digits = number > 0 && number < 1 ? { maximumSignificantDigits: 2 } : { maximumFractionDigits: number < 10 ? 1 : 0 };
  return number.toLocaleString(undefined, digits);
}
