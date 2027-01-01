const path = require('node:path');
const { config } = require('dotenv');
const setAuth = require('../lib/gapis');
const updateEarnings = require('../lib/updateEarnings');
const notifyByEmail = require('../lib/notifyByEmail');

config({ path: path.resolve(__dirname, '../.env'), quiet: true });

/** @param {ReturnType<typeof updateEarnings.begin>} [started] */
module.exports = async (started) => {
  try {
    // A part of the run, so that payouts are held when it fails.
    await updateEarnings(undefined, undefined, { prepare: setAuth, started });
    notifyByEmail('dellevenjack+notification@gmail.com', 'Ajit Kumar', 'Monthly cron job completed', 'Cron job completed successfully');
  } catch (error) {
    notifyByEmail('me@ajitkumar.dev', 'Ajit Kumar', 'Monthly cron job failed', `Cron job failed, ${error.message}`);
    // Passed on, so that the run is saved as failed and the admin panel doesn't call it good.
    throw error;
  }
};
module.exports.begin = updateEarnings.begin;
