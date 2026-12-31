/**
 * Express leaves `req.body` undefined for a request without a body that a parser read,
 * so reading a field of it would throw and the request would end as a 500.
 * With an empty body the handlers refuse the missing fields themselves.
 */
function emptyBody(req, _res, next) {
  req.body ??= {};
  next();
}

module.exports = emptyBody;
