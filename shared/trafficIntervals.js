const INTERVALS = { live: 5000, '30d': 300000 };

/** The ms between updates of a traffic range. Longer ranges change slowly and take more work to read. */
function trafficInterval(range) {
  return INTERVALS[range] || 60000;
}

module.exports = { trafficInterval };
