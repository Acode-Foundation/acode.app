const { Router } = require('express');
const { exec } = require('node:child_process');
const db = require('../lib/db');
const AppConfig = require('../entities/appConfig');
const log = require('../lib/log')('server');

const apis = Router();

apis.use('/user', require('../apis/user'));
apis.use('/account', require('../apis/account'));
apis.use('/api-keys', require('../apis/apiKey'));
apis.use('/login', require('../apis/login'));
apis.use('/plugin-stats', require('../apis/pluginStats'));
apis.use(['/plugin', '/plugins'], require('../apis/plugin'));
apis.use('/password', require('../apis/password'));
apis.use('/otp', require('../apis/otp'));
apis.use(['/comments', '/comment'], require('../apis/comment'));
apis.use('/faqs', require('../apis/faqs'));
apis.use('/promotions', require('../apis/promotions'));
apis.use('/pro-events', require('../apis/proEvents'));
apis.use('/pro-link', require('../apis/proLink'));
apis.use('/admin', require('../apis/admin'));
apis.use(['/sponsor', '/sponsors'], require('../apis/sponsor'));
apis.use('/razorpay', require('../apis/razorpay'));
apis.use('/purchases', require('../apis/purchases'));
apis.use('/team', require('../apis/team'));

apis.get('/status', (_req, res) => {
  res.json({ status: 'ok' });
});

apis.get('/payment-threshold', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    res.json({ threshold: await AppConfig.getPaymentThreshold() });
  } catch {
    res.status(503).json({ error: 'Payment threshold temporarily unavailable.' });
  }
});

apis.get('/server-time', (_req, res) => {
  try {
    const rows = db.prepare('select current_timestamp as time').get();
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

apis.get('/telegram-members-count', async (_req, res) => {
  exec('curl -s https://t.me/foxdebug_acode', (err, stdout, stderr) => {
    if (err) {
      log.error('Telegram members not counted', { error: err });
      res.status(500).json({ error: err });
      return;
    }

    if (stderr) {
      log.error('Telegram members not counted', { error: stderr });
      res.status(500).json({ error: stderr });
      return;
    }

    let [, count] = /<div class="tgme_page_extra">(.+) members/i.exec(stdout) || [];
    if (count) {
      count = count.replace(/\D/g, '');
      res.send({
        schemaVersion: 1,
        label: 'Telegram Members',
        message: `${count} members`,
        color: '#24A1DE',
        cacheSeconds: 3600,
      });
    } else {
      res.status(500).send('Not found');
    }
  });
});

module.exports = apis;
