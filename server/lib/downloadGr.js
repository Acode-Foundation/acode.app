// download Google Earnings reports using google cloud/storage

const path = require('node:path');
const { addAbortSignal } = require('node:stream');
const { setTimeout: wait } = require('node:timers/promises');
const JsZip = require('jszip');
const csvToJSON = require('csvtojson');
const { Storage } = require('@google-cloud/storage');
const log = require('./log')('earnings');

const storage = new Storage({
  projectId: 'pc-api-7966583793961491942-480',
  keyFilename: path.resolve(process.cwd(), 'data', 'key.json'),
  // Of signing in, which all requests wait for. The package ignores a `timeout` for the others.
  clientOptions: { transporterOptions: { timeout: 30_000 } },
});

/** For a whole report, with everything that is repeated. */
const TIME_LIMIT = 5 * 60_000;
/** As many as the package makes for its other requests. */
const RETRIES = 3;

// cloud storage URI
// gs://pubsite_prod_7966583793961491942/earnings/

const bucketName = 'pubsite_prod_7966583793961491942';
const bucket = storage.bucket(bucketName);

/**
 * Download a Google Earnings report from Google Cloud Storage
 * @param {number} year Year to download
 * @param {number} month Month of the year to download, 1-12
 * @param {'earnings'|'sales'} type
 * @returns {Promise<Order[] & {missing?: boolean}>} empty and `missing` when Google has not published the report
 * @throws {Error} also if Google takes too long
 */
async function downloadReport(year, month, type = 'earnings') {
  if (month < 10) {
    month = `0${month}`;
  }

  // const prefix = `earnings/earnings_${year}02`;
  let prefix;

  if (type === 'earnings') {
    prefix = `earnings/earnings_${year}${month}`;
  } else if (type === 'sales') {
    prefix = `sales/salesreport_${year}${month}`;
  } else {
    throw new Error('Invalid report type');
  }

  log.debug('Downloading a Google report', { report: prefix });
  const data = await loadReport(prefix);
  if (!data) return Object.assign([], { missing: true });

  const content = await new JsZip().loadAsync(data);
  const [csv] = Object.values(content.files);

  const csvData = await csv.async('string');
  return csvToJSON().fromString(csvData);
}

/**
 * @param {string} prefix
 * @returns {Promise<Buffer | undefined>} nothing if there is no such report
 */
async function loadReport(prefix) {
  const signal = AbortSignal.timeout(TIME_LIMIT);
  const late = new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error(`Google did not send the report ${prefix} in time`)), { once: true });
  });
  const load = async () => {
    const [files] = await bucket.getFiles({ prefix });
    const [file] = files;
    // Whether Google ever does this isn't known. Orders in the others would be paid as estimates, but a corrected copy must not
    // count twice.
    if (files.length > 1) log.warn('Google has several files for a report, only the first is read', { report: prefix, files: files.length });
    return file && readFile(file, signal);
  };
  // The list can't be stopped, only left.
  return Promise.race([load(), late]);
}

/**
 * Like `file.download()`, but without two faults of the packages:
 * - They add up to 12 listeners for one event to the response, and Node warns of a leak above 10. The limit has some room, because
 *   an update can change the number.
 * - When they repeat a download after an answer such as 503, they leave a rejection that nobody can catch, which ends a process
 *   without a listener for it. So their retries are off for the file, and done here.
 * The signal stops the response and not the stream of the package: an answer to a stopped stream leaves such a rejection, too.
 * @param {import('@google-cloud/storage').File} file
 * @param {AbortSignal} signal
 * @returns {Promise<Buffer>}
 * @throws {Error} also if the checksum of the data is wrong
 */
async function readFile(file, signal) {
  file.interceptors.push({ request: (options) => ({ ...options, maxRetries: 0 }) });
  for (let attempt = 1; ; attempt += 1) {
    try {
      signal.throwIfAborted();
      const stream = file.createReadStream().on('response', (response) => addAbortSignal(signal, response.setMaxListeners(20)));
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      return Buffer.concat(chunks);
    } catch (error) {
      // The package doesn't know two of them: no usable answer, and an answer of unknown length that broke off.
      const isBroken = error.name === 'FetchError' || error.code === 'ERR_STREAM_PREMATURE_CLOSE';
      const isTemporary = isBroken || storage.retryOptions.retryableErrorFn(error);
      if (!isTemporary || signal.aborted || attempt > RETRIES) throw error;
      await wait(2 ** attempt * 1000 + Math.random() * 1000, undefined, { signal });
    }
  }
}

module.exports = downloadReport;
