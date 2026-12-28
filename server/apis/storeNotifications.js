const express = require('express');
const { readAppStoreNotification } = require('../lib/appStoreNotification');
const { resume } = require('../lib/failedRequests');
const { readGooglePlayNotification, verifyPushToken } = require('../lib/googlePlayNotification');
const { storeNotificationLimiter } = require('../lib/rateLimits');
const StoreNotificationError = require('../lib/storeNotificationError');

const route = express.Router();

// The App Store and Google Play report purchases, refunds and more here, which is only checked and logged. How to set them up
// is in docs/store-notifications.md. After any answer other than 2xx they send it again, except the sandbox of the App Store.
// main.js mounts this before its own parsers, so that nobody can make the server read more than a notification needs.
route.use(storeNotificationLimiter, express.json({ limit: '128kb' }), resume);

route.post('/app-store', async (req, res) => {
  await readAppStoreNotification(req.body?.signedPayload);
  res.sendStatus(204);
});

route.post('/google-play', async (req, res) => {
  await verifyPushToken(req.headers.authorization);
  readGooglePlayNotification(req.body);
  res.sendStatus(204);
});

route.use((error, _req, res, next) => {
  if (!(error instanceof StoreNotificationError)) return next(error);
  // What was refused is only in the failure log, which counts equal ones together, because anyone can send that.
  if (error.status === 503) console.error(error.message, error.reason);
  res.status(error.status).send({ error: error.message });
});

module.exports = route;
