const { Router } = require('express');
const ProLinkRequest = require('../entities/proLinkRequest');
const { getWebLoggedInUser } = require('../lib/helpers');
const { notifyAdmins, readReceipt } = require('../lib/proLink');
const { findProOrder } = require('../lib/proStoreOrder');
const { proLinkLimiter } = require('../lib/rateLimits');
const { STORES, parseOrderId } = require('../../shared/proLink');

const { ProLinkError } = ProLinkRequest;
const route = Router();

// Requests to add Pro that was bought in the App Store or on Google Play to the signed-in account. Admins decide about
// them in the admin panel, see `/pro-links` in admin.js.
route.use(async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const user = await getWebLoggedInUser(req);
  if (!user) return res.status(401).send({ error: 'Please sign in to link your purchase.' });
  next();
});

route.get('/', (req, res) => {
  res.send({ request: present(ProLinkRequest.latestOf(req.user.id)) });
});

route.post('/', proLinkLimiter, async (req, res) => {
  const { store, orderId: text } = req.body || {};
  if (typeof store !== 'string' || !Object.hasOwn(STORES, store)) throw new ProLinkError(400, 'Please choose where you bought Pro.');
  const orderId = parseOrderId(store, text);
  if (!orderId) throw new ProLinkError(400, `This isn’t a ${STORES[store].label} order ID. It looks like ${STORES[store].example}.`);
  const request = { userId: req.user.id, store, orderId };
  // What can be refused at once comes first, and the store last.
  ProLinkRequest.check(request);
  const receipt = await readReceipt(req.files?.receipt);
  const order = await findProOrder(store, orderId);

  ProLinkRequest.add({ ...request, ...order, receipt });
  res.status(201).send({ request: present(ProLinkRequest.latestOf(req.user.id)) });
  notifyAdmins();
});

route.delete('/', (req, res) => {
  if (!ProLinkRequest.withdraw(req.user.id)) throw new ProLinkError(409, 'Your request was already reviewed. Reload the page to see the answer.');
  res.send({ request: present(ProLinkRequest.latestOf(req.user.id)) });
});

route.use((error, _req, res, next) => {
  if (error instanceof ProLinkError) return res.status(error.status).send({ error: error.message });
  next(error);
});

function present(row) {
  if (!row) return null;
  return { store: row.store, orderId: row.order_id, status: row.status, reason: row.reason, createdAt: row.created_at, decidedAt: row.decided_at };
}

module.exports = route;
