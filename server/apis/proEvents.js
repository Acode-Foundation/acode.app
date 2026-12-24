const { Router } = require('express');
require('../entities/proEventDay');
const { recordEvent } = require('../lib/proEvents');
const { proEventLimiter } = require('../lib/rateLimits');

const router = Router();

router.post('/', proEventLimiter, (req, res, next) => {
  try {
    if (!recordEvent(req)) return res.status(400).json({ error: 'Invalid event' });
    res.sendStatus(204);
  } catch (error) {
    next(error);
  }
});

module.exports = router;
