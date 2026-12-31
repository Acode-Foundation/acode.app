const { Router } = require('express');
const User = require('../entities/user');
const { getLoggedInUser } = require('../lib/helpers');
const linkPurchase = require('../lib/linkPurchase');
const { purchaseLinkLimiter } = require('../lib/rateLimits');

const MAX_PURCHASES = 20;
const route = Router();

// The app sends the purchases that the store has on the device, so that they also work where the same account is signed in.
// People who can't do that ask on the website instead, see proLink.js.
route.post('/link', purchaseLinkLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const user = await getLoggedInUser(req);
  if (!user) return res.status(401).send({ error: 'Please sign in to link your purchases.' });
  const purchases = req.body?.purchases;
  if (!Array.isArray(purchases) || !purchases.length || purchases.length > MAX_PURCHASES) {
    return res.status(400).send({ error: `Send 1 to ${MAX_PURCHASES} purchases.` });
  }

  const results = await Promise.all(
    purchases.map(async (purchase) => ({ productId: purchase?.productId, ...(await linkPurchase(user, purchase ?? {})) })),
  );
  const [{ acode_pro: pro }] = await User.get([User.ACODE_PRO], [User.ID, user.id]);
  res.send({ results, pro: Boolean(pro) });
});

module.exports = route;
