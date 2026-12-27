const express = require('express');
const UserSettings = require('../entities/userSettings');
const { resume } = require('../lib/failedRequests');
const { getLoggedInUser } = require('../lib/helpers');
const { settingsSyncLimiter } = require('../lib/rateLimits');
const { LIMITS, NotProError, SettingsError } = require('../lib/settingsDocument');
const { listVersions, read, readVersion, write } = require('../lib/settingsSync');

const route = express.Router();
// main.js mounts this before its own parsers, so that a body is only read from accounts that may sync. The first upload
// has the whole document, with some room for the rest of the request.
const parseBody = express.json({ limit: LIMITS.bytes + 16 * 1024 });

route.use(settingsSyncLimiter, async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const user = await getLoggedInUser(req);
  if (!user) return res.status(401).send({ error: 'Not logged in.' });
  if (user.authType !== 'app') return res.status(403).send({ error: 'Settings can only be synced in the Acode app.' });
  // A device's requests use whoever is signed in when they are sent, which may no longer be the one its settings belong to.
  if (Number(req.query.user) !== user.id) return res.status(412).send({ error: 'Another account is signed in.' });
  next();
});

// Also without Pro, so that a copy can always be removed.
route.delete('/', (req, res) => {
  UserSettings.erase(req.user.id);
  res.sendStatus(204);
});

route.use((req, _res, next) => {
  if (!req.user.acode_pro) throw new NotProError();
  next();
});

route.get('/', (req, res) => {
  const known = Number(req.query.revision);
  // Most checks find nothing new, and don't need the content for that.
  if (known && known === UserSettings.getRevision(req.user.id)) return res.send({ revision: known, unchanged: true });
  res.send(read(req.user.id));
});

route.patch('/', parseBody, resume, (req, res) => {
  const { baseRevision, changes } = req.body ?? {};
  if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) throw new SettingsError(400, 'Invalid base revision.');

  const { conflict, ...result } = write(req.user.id, baseRevision, changes);
  if (conflict) return res.status(409).send({ error: 'The settings were changed by another device.', ...result });
  res.send(result);
});

route.get('/history', (req, res) => {
  res.send({ versions: listVersions(req.user.id) });
});

route.get('/history/:revision', (req, res) => {
  const version = readVersion(req.user.id, Number(req.params.revision));
  if (!version) return res.status(404).send({ error: 'Version not found.' });
  res.send(version);
});

route.use((error, _req, res, next) => {
  if (error instanceof SettingsError) return res.status(error.status).send({ error: error.message, key: error.key });
  // Errors of the body parser have the body attached, which must not be logged.
  if (error.type === 'entity.too.large') return res.status(413).send({ error: 'These settings are too large to sync.' });
  if (error.expose) return res.status(error.status).send({ error: 'Invalid request body.' });
  next(error);
});

module.exports = route;
