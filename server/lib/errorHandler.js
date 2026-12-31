const { STATUS_CODES } = require('node:http');
const { BusyError } = require('../password');
const log = require('./log')('server');

function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  if (err.message === 'Unexpected end of form') {
    res.status(400).send({ error: 'Upload was interrupted. Please try again.' });
    return;
  }
  if (isRequestError(err)) {
    // Not logged, and without its message: errors of the body parser contain the body, such as a password.
    res.status(err.status).send({ error: STATUS_CODES[err.status] || 'Bad Request' });
    return;
  }
  if (err instanceof BusyError) {
    res.status(503).set('Retry-After', '5').send({ error: err.message });
    return;
  }
  // The path without the query, which can contain anything.
  log.error('Request failed', { request: `${req.method} ${req.path}`, error: err });
  res.status(500).send({ error: 'Internal server error' });
}

/**
 * Whether Express refused the request itself, such as a body that is not JSON or a URL that can't be decoded.
 * A `status` alone doesn't say that: errors of Google and Apple have the status of their answer to us.
 * Neither does a 404: Express only raises it for a file that we wanted to send ourselves.
 */
function isRequestError({ status, expose, name }) {
  return status >= 400 && status < 500 && status !== 404 && (expose === true || name === 'URIError');
}

module.exports = errorHandler;
