const crypto = require('node:crypto');
const http = require('node:http');
const { createRequire } = require('node:module');

// The library that checks the signatures brings both along.
const libraryRequire = createRequire(require.resolve('@apple/app-store-server-library'));
const { KJUR } = libraryRequire('jsrsasign');
const jsonwebtoken = libraryRequire('jsonwebtoken');

const { asn1 } = KJUR;
const NAMES = { root: '/CN=Test Root', intermediate: '/CN=Test Intermediate', leaf: '/CN=Test Leaf', ocsp: '/CN=Test OCSP' };
/** Apple marks the certificates that sign for the App Store with these. */
const INTERMEDIATE_MARK = { extname: '1.2.840.113635.100.6.2.1', extn: '0500' };
const LEAF_MARK = { extname: '1.2.840.113635.100.6.11.1', extn: '0500' };
const AUTHORITY = { extname: 'basicConstraints', cA: true, critical: true };

/**
 * Signs like the App Store, with a certificate chain of its own and a server that says whether a certificate was revoked.
 * `ocsp.answer` is what that server says: good, revoked, tryLater, html or error.
 * @param {object} [options]
 * @param {string} [options.leafUntil] When the certificate that signs expires, as YYMMDDhhmmssZ
 */
module.exports = async function createAppStoreSigner({ leafUntil } = {}) {
  const ocsp = { answer: 'good' };
  const issuers = new Map();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (ocsp.answer === 'error') return res.writeHead(500).end();
    if (ocsp.answer === 'html') return res.end('<html>Please try again</html>');
    res.end(Buffer.from(answer(ocsp.answer, Buffer.concat(chunks).toString('hex'), issuers), 'hex'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const access = { extname: 'authorityInfoAccess', array: [{ ocsp: `http://127.0.0.1:${server.address().port}` }] };

  const keys = { root: createKeys('P-384'), intermediate: createKeys('P-384'), leaf: createKeys('P-256'), ocsp: createKeys('P-256') };
  const root = certificate(1, 'root', 'root', keys, [AUTHORITY]);
  const intermediate = certificate(2, 'intermediate', 'root', keys, [AUTHORITY, access, INTERMEDIATE_MARK]);
  const leaf = certificate(3, 'leaf', 'intermediate', keys, [access, LEAF_MARK], leafUntil);
  for (const [name, pem] of Object.entries({ root, intermediate })) {
    const signer = certificate(4, 'ocsp', name, keys, [{ extname: 'extKeyUsage', array: ['ocspSigning'] }]);
    issuers.set(new asn1.ocsp.CertID().getParamByCerts(pem, pem, 'sha256').isskey, { signer, key: keys.ocsp.privateKey });
  }

  const chain = [leaf, intermediate, root].map((pem) => new crypto.X509Certificate(pem).raw);
  return {
    ocsp,
    root: chain[2],
    sign: (payload) =>
      jsonwebtoken.sign(JSON.stringify(payload), keys.leaf.privateKey, {
        algorithm: 'ES256',
        header: { x5c: chain.map((der) => der.toString('base64')) },
      }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

function createKeys(namedCurve) {
  return crypto.generateKeyPairSync('ec', {
    namedCurve,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
}

function certificate(serial, subject, issuer, keys, ext, notafter = '490101000000Z') {
  return new asn1.x509.Certificate({
    version: 3,
    serial: { int: serial },
    sigalg: 'SHA384withECDSA',
    issuer: { str: NAMES[issuer] },
    subject: { str: NAMES[subject] },
    notbefore: '250101000000Z',
    notafter,
    sbjpubkey: keys[subject].publicKey,
    ext,
    cakey: keys[issuer].privateKey,
  }).getPEM();
}

function answer(status, request, issuers) {
  if (status === 'tryLater') return new asn1.ocsp.OCSPResponse({ resstatus: 'tryLater' }).getEncodedHex();
  const [{ alg, issname, isskey, sbjsn }] = new asn1.ocsp.OCSPParser().getOCSPRequest(request).array;
  const { signer, key } = issuers.get(isskey);
  const time = (offset) => `${new Date(Date.now() + offset).toISOString().replace(/[-:T]|\.\d+Z$/g, '')}Z`;
  return new asn1.ocsp.OCSPResponse({
    resstatus: 'successful',
    restype: 'ocspBasic',
    respid: { name: { str: NAMES.ocsp } },
    prodat: time(0),
    array: [
      {
        certid: { alg, issname, isskey, sbjsn },
        status: status === 'revoked' ? { status, time: time(-60_000) } : { status },
        thisupdate: time(-60_000),
        nextupdate: time(86_400_000),
      },
    ],
    sigalg: 'SHA256withECDSA',
    reskey: key,
    certs: [signer],
  }).getEncodedHex();
}
