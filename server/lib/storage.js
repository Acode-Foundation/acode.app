const fs = require('node:fs/promises');

/**
 * How full the disk is, for the Health tab of the admin panel.
 * @param {string} dataDir a folder on the disk that is measured
 */
function createStorage(dataDir) {
  /** The disk is that of the whole server, which other sites share. */
  async function disk() {
    const stats = await fs.statfs(dataDir).catch(() => null);
    if (!stats?.blocks) return null;
    const total = stats.blocks * stats.bsize;
    // What is left for this process, without the part that only root may use.
    const free = stats.bavail * stats.bsize;
    return { total, free, used: Math.max(0, total - stats.bfree * stats.bsize) };
  }

  return { disk };
}

module.exports = { createStorage };
