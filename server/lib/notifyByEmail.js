const sendEmail = require('./sendEmail');

/**
 * Sends an email that nothing waits for, such as after the response. It never rejects: a refused email is only logged,
 * because an unhandled rejection would end the process. Await `sendEmail` instead if the caller must know that it failed.
 * @param {string} email
 * @param {string} name
 * @param {string} subject
 * @param {string} message HTML
 */
async function notifyByEmail(email, name, subject, message) {
  try {
    await sendEmail(email, name, subject, message);
  } catch (error) {
    // SMTP errors often quote the recipient, so only the subject and the error codes are logged.
    console.error('Email "%s" failed: %s', subject, [error?.code, error?.responseCode].filter(Boolean).join(' ') || 'unknown error');
  }
}

module.exports = notifyByEmail;
