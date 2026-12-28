/**
 * For the log, where a time that can't be read must not keep a notification from being handled.
 * @param {string | number | undefined} milliseconds
 */
module.exports = function storeEventTime(milliseconds) {
  const time = new Date(Number(milliseconds));
  return Number.isNaN(time.getTime()) ? 'unknown time' : time.toISOString();
};
