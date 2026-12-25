const path = require('node:path');
const { config } = require('dotenv');
const setAuth = require('../lib/gapis');
const updateEarnings = require('../lib/updateEarnings');
const sendEmail = require('../lib/sendEmail');

config({ path: path.resolve(__dirname, '../.env') });

/** @param {ReturnType<typeof updateEarnings.begin>} [started] */
module.exports = async (started) => {
  try {
    // A part of the run, so that payouts are held when it fails.
    await updateEarnings(undefined, undefined, { prepare: setAuth, started });
    sendEmail('dellevenjack+notification@gmail.com', 'Ajit Kumar', 'Monthly cron job completed', 'Cron job completed successfully');
  } catch (error) {
    sendEmail('me@ajitkumar.dev', 'Ajit Kumar', 'Monthly cron job failed', `Cron job failed, ${error.message}`);
    console.error(error);
  }
};
module.exports.begin = updateEarnings.begin;
