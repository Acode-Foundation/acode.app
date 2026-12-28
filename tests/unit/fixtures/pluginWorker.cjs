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
// As { subject, html }.
const emails = [];
let emailsAreRefused = false;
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
  if (request.endsWith('lib/sendEmail') || request === './sendEmail') {
    return async (_address, _name, subject, html) => {
      emails.push({ subject, html });
      if (emailsAreRefused) throw new Error('Refused');
    };
  }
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

// The moment the new version is saved but its icon is not.
const { writeFile } = fs.promises;
fs.promises.writeFile = async (file, ...rest) => {
  if (path.basename(path.dirname(String(file))) === 'icons') await reach('icon');
  return writeFile(file, ...rest);
};

const { rm } = fs.promises;
fs.promises.rm = async (file, options) => {
  if (path.basename(path.dirname(String(file))) === 'pending') await reach('discard');
  return rm(file, options);
};

const helpers = requireServer('./lib/helpers');
const admin = { id: 1, name: 'Dev', email: 'dev@example.com', isAdmin: true };
let webUser = admin;
helpers.getWebLoggedInUser = async () => webUser;
let apiKey = null;
requireServer('./lib/apiKeyAuth').getApiKeyAuth = async () => apiKey;
// main.js loads every API, which creates all tables.
for (const file of fs.readdirSync(path.join(root, 'server/entities'))) {
  if (file.endsWith('.js')) requireServer(`./entities/${file}`);
}
const JSZip = requireServer('jszip');
const api = requireServer('./apis/plugin');

// The moment an approval has read the plugin, but not changed its status yet.
const plugins = requireServer('./entities/plugin');
const { get } = plugins;
plugins.get = async (columns, ...rest) => {
  const rows = await get.call(plugins, columns, ...rest);
  if (columns.includes('created_at')) await reach('compare');
  return rows;
};

async function call(method, routePath, { body = {}, files, params = {}, query = {}, router = api } = {}) {
  const { route } = router.stack.find((layer) => layer.route?.path === routePath && layer.route.methods[method]);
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
  await route.stack.at(-1).handle({ headers: {}, ip: '127.0.0.1', body, files, params, query, adminUser: admin }, res);
  return response;
}

async function upload(method, { id, version, price, minVersionCode, changelogs, name = id, readme = 'Read me' }) {
  const zip = new JSZip();
  zip.file('plugin.json', JSON.stringify({ id, name, version, minVersionCode, changelogs, main: 'main.js', ...(price && { price }) }));
  zip.file('readme.md', readme);
  zip.file('icon.png', 'icon');
  return call(method, '/', { files: { plugin: { data: await zip.generateAsync({ type: 'nodebuffer' }) } } });
}

let background;
const commands = {
  create: (plugin) => upload('post', plugin),
  update: (plugin) => upload('put', plugin),
  remove: (id) => call('delete', '/:id', { params: { id }, query: { mode: 'hard' } }),
  review: (scanId, action) => call('post', '/scans/:scanId/review', { params: { scanId }, body: { action } }),
  // `shown` is the plugin as the page of the admin got it.
  setStatus: (id, status, shown, reason) => call('patch', '/', { body: { id, status, shown, reason } }),
  // The same from the list of the admin panel, with the number of the status.
  setStatusInPanel: (id, status, shown) => call('patch', '/plugin', { body: { id, status, shown }, router: requireServer('./apis/admin') }),
  start: async () => {
    background = (await api.reconcilePublishingScans())?.background;
  },
  startFinished: () => background,
  pauseAt: (step) => {
    pauseAt = step;
  },
  // Uploads from now on come from a CI with a key for this plugin.
  useApiKey: (id, userId = 1) => {
    const key = { name: 'CI', token_prefix: 'acode_Ab12', scopes: ['plugin:publish'], plugin_ids: [id] };
    apiKey = { key, user: { id: userId, name: 'Dev', email: 'dev@example.com' } };
  },
  // Uploads from now on come from this account, which is not an admin.
  signInAs: (id) => {
    webUser = { id, name: 'Other', email: 'other@example.com' };
  },
  setDeveloperStatus: (id, status, reason) =>
    call('put', '/user/:id/developer-status', { params: { id }, body: { status, reason }, router: requireServer('./apis/admin') }),
  setEditor: (id, editor) => call('patch', '/:id/supported-editor', { params: { id }, body: { supported_editor: editor } }),
  transfer: (id, email) => call('post', '/:id/transfer', { params: { id }, body: { email, agreed: true } }),
  answerTransfer: (requestId, action) => call('post', '/transfer-requests/:requestId/:action', { params: { requestId, action } }),
  users: (query) => call('get', '/users', { query, router: requireServer('./apis/admin') }),
  emails: () => emails,
  refuseEmails: () => {
    emailsAreRefused = true;
  },
  // Such as while another process keeps the database locked for longer than a query waits.
  statusCannotBeRead: () => {
    const read = plugins.get;
    plugins.get = async (columns, ...rest) => {
      if (String(columns) === 'status') throw new Error('database is locked');
      return read(columns, ...rest);
    };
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
