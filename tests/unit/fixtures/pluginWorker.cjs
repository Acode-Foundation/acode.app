// One cluster worker: the real plugin API, running from a temporary copy of the server (see serverCopy.cjs).
// The parent sends { id, command, args } and gets { id, result }. A paused step sends { paused } and waits for 'resume'.
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const root = process.argv[2];
const requireServer = Module.createRequire(path.join(root, 'server/main.js'));

let pauseAt = null;
let resume = null;
async function reach(step) {
  if (pauseAt !== step) return;
  pauseAt = null;
  const resumed = new Promise((resolve) => {
    resume = resolve;
  });
  process.send({ paused: step });
  await resumed;
}

// Nothing here may contact Google or send an email.
const googleCalls = [];
// Prices that were set, once per app.
const patches = [];
let playIsUp = false;
const androidpublisher = {
  monetization: {
    convertRegionPrices: async ({ requestBody }) => {
      googleCalls.push(requestBody.price.units);
      await reach('sku');
      return { data: { regionVersion: { version: 'test' }, convertedRegionPrices: {} } };
    },
    onetimeproducts: {
      get: async () => {
        if (!playIsUp) throw new Error('offline');
        return { data: {} };
      },
      patch: async ({ requestBody }) => {
        patches.push(requestBody.purchaseOptions[0].regionalPricingAndAvailabilityConfigs[0].price.units);
      },
      purchaseOptions: { batchUpdateStates: async () => {} },
    },
  },
};
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'googleapis') return { google: { androidpublisher: () => androidpublisher, auth: {}, options() {} } };
  if (request.endsWith('lib/sendEmail') || request === './sendEmail') return async () => {};
  return load.call(this, request, ...rest);
};
global.fetch = async () => {
  throw new Error('offline');
};

// The moment the new zip is live but the plugin row still has the old version.
const { rename } = fs.promises;
fs.promises.rename = async (from, to) => {
  await rename(from, to);
  if (from.endsWith('.upload')) await reach('swap');
};

const { rm } = fs.promises;
fs.promises.rm = async (file, options) => {
  if (path.basename(path.dirname(String(file))) === 'pending') await reach('discard');
  return rm(file, options);
};

const helpers = requireServer('./lib/helpers');
helpers.getWebLoggedInUser = async () => ({ id: 1, name: 'Dev', email: 'dev@example.com', isAdmin: true });
// main.js loads every API, which creates all tables.
for (const file of fs.readdirSync(path.join(root, 'server/entities'))) {
  if (file.endsWith('.js')) requireServer(`./entities/${file}`);
}
const JSZip = requireServer('jszip');
const api = requireServer('./apis/plugin');

async function call(method, routePath, { body = {}, files, params = {}, query = {} } = {}) {
  const { route } = api.stack.find((layer) => layer.route?.path === routePath && layer.route.methods[method]);
  const response = { status: 200, body: null };
  const res = {
    status(code) {
      response.status = code;
      return res;
    },
    send(value) {
      response.body = value;
      return res;
    },
  };
  await route.stack.at(-1).handle({ headers: {}, ip: '127.0.0.1', body, files, params, query }, res);
  return response;
}

async function upload(method, { id, version, price }) {
  const zip = new JSZip();
  zip.file('plugin.json', JSON.stringify({ id, name: id, version, main: 'main.js', ...(price && { price }) }));
  zip.file('readme.md', 'Read me');
  zip.file('icon.png', 'icon');
  return call(method, '/', { files: { plugin: { data: await zip.generateAsync({ type: 'nodebuffer' }) } } });
}

let background;
const commands = {
  create: (plugin) => upload('post', plugin),
  update: (plugin) => upload('put', plugin),
  remove: (id) => call('delete', '/:id', { params: { id }, query: { mode: 'hard' } }),
  review: (scanId, action) => call('post', '/scans/:scanId/review', { params: { scanId }, body: { action } }),
  start: async () => {
    background = (await api.reconcilePublishingScans())?.background;
  },
  startFinished: () => background,
  pauseAt: (step) => {
    pauseAt = step;
  },
  googleCalls: () => googleCalls,
  playIsUp: () => {
    playIsUp = true;
  },
  patches: () => patches,
};

process.on('message', async (message) => {
  if (message === 'resume') {
    resume();
    return;
  }
  try {
    process.send({ id: message.id, result: (await commands[message.command](...message.args)) ?? null });
  } catch (error) {
    process.send({ id: message.id, error: error.stack });
  }
});
process.send('ready');
