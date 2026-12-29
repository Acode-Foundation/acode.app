const { escapeExpression } = require('handlebars');
const sharp = require('sharp');
const User = require('../entities/user');
const { ProLinkError } = require('../entities/proLinkRequest');
const { MAX_RECEIPT_MB, STORES } = require('../../shared/proLink');
const sendEmail = require('./sendEmail');
const { MAX_INPUT_PIXELS, isKeptFormat } = require('./sponsorImage');

const PDF = 'application/pdf';
/** Screenshots of a whole email are long, and their text must stay readable. WebP allows 16383 pixels a side. */
const MAX_WIDTH = 1600;
const MAX_HEIGHT = 12000;

/**
 * Checks an uploaded receipt by its content, whatever its name or type claims. Images are stored as WebP: that is smaller,
 * and leaves out what a camera adds, such as the place.
 * @param {{ data: Buffer } | { data: Buffer }[] | undefined} file from express-fileupload
 * @returns {Promise<{ type: string, content: Buffer }>}
 */
async function readReceipt(file) {
  if (Array.isArray(file)) throw new ProLinkError(400, 'Please attach one file only.');
  const data = file?.data;
  if (!data?.length) throw new ProLinkError(400, 'Please attach your receipt.');
  if (data.length > MAX_RECEIPT_MB * 1024 * 1024) throw new ProLinkError(413, `The receipt can have up to ${MAX_RECEIPT_MB} MB.`);
  if (data.toString('latin1', 0, 5) === '%PDF-') return { type: PDF, content: data };
  try {
    if (!isKeptFormat(data)) throw new Error('Unknown format');
    const content = await sharp(data, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate()
      .resize(MAX_WIDTH, MAX_HEIGHT, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 85 })
      .toBuffer();
    return { type: 'image/webp', content };
  } catch {
    throw new ProLinkError(400, 'The receipt has to be a PNG, JPEG or WebP image, or a PDF.');
  }
}

/** The headers to show a receipt with. It comes from a stranger, so a PDF is only downloaded and nothing in it may run here. */
function receiptHeaders(id, type) {
  return {
    'Content-Type': type,
    'Content-Disposition': type === PDF ? `attachment; filename="receipt-${id}.pdf"` : `inline; filename="receipt-${id}.webp"`,
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  };
}

/** Never blocks or fails the request, like the other notifications. */
function notifyAdmins() {
  User.get([User.EMAIL, User.NAME], [User.ROLE, 'admin'])
    .then((admins) =>
      Promise.all(
        admins.map(({ email, name }) =>
          sendEmail(
            email,
            name,
            'Acode Pro link request waiting for review',
            '<p>Someone asked to link Acode Pro from a store to their account. Review it in the admin panel (Pro requests).</p>',
          ),
        ),
      ),
    )
    .catch((error) => console.error('Failed to notify admins about a Pro link request:', reasonOf(error)));
}

/**
 * @param {{ user_name: string, user_email: string, store: string, order_id: string }} request
 * @param {'approved' | 'rejected' | 'removed'} outcome
 * @param {string} [reason]
 */
function notifyRequester(request, outcome, reason) {
  const order = `${STORES[request.store].label} order ${escapeExpression(request.order_id)}`;
  const why = `<p><strong>Reason:</strong> ${escapeExpression(reason)}</p>`;
  const [subject, message] = {
    approved: [
      'Acode Pro is now on your account',
      `<p>We linked your ${order} to your Acode account. Sign in with this account in the Acode app to use settings sync. If you were signed in already, restart the app.</p>`,
    ],
    rejected: [
      'We couldn’t link your Acode Pro purchase',
      `<p>We couldn’t link your ${order} to your Acode account.</p>${why}<p>You can send a new request at https://acode.app/link-pro. Pro in the app itself isn’t affected.</p>`,
    ],
    removed: ['Acode Pro was removed from your account', `<p>Your ${order} is no longer linked to your Acode account.</p>${why}`],
  }[outcome];
  sendEmail(request.user_email, request.user_name, subject, message).catch((error) =>
    console.error('Failed to email about a Pro link request:', reasonOf(error)),
  );
}

/** Only codes for the log, because the errors of a mail server contain the address. */
function reasonOf(error) {
  return [error?.code, error?.responseCode].filter(Boolean).join(' ') || (error?.name ?? 'unknown');
}

module.exports = { readReceipt, receiptHeaders, notifyAdmins, notifyRequester };
