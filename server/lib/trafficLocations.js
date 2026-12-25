const geoip = require('geoip-lite');
const { iso31662 } = require('iso-3166');

const MAX_REGIONS = 20;
/** Region codes that the IP data still uses after ISO 3166-2 changed them. */
const RENAMED = {
  'IN-CT': 'IN-CG',
  'IN-OR': 'IN-OD',
  'IN-TG': 'IN-TS',
  'IN-UT': 'IN-UK',
  'ZA-GT': 'ZA-GP',
  'ZA-NL': 'ZA-KZN',
  'PL-DS': 'PL-02',
  'PL-KP': 'PL-04',
  'PL-LU': 'PL-06',
  'PL-LB': 'PL-08',
  'PL-LD': 'PL-10',
  'PL-MA': 'PL-12',
  'PL-MZ': 'PL-14',
  'PL-OP': 'PL-16',
  'PL-PK': 'PL-18',
  'PL-PD': 'PL-20',
  'PL-PM': 'PL-22',
  'PL-SL': 'PL-24',
  'PL-SK': 'PL-26',
  'PL-WN': 'PL-28',
  'PL-WP': 'PL-30',
  'PL-ZP': 'PL-32',
};
/** Without long-vowel marks, as in Maharashtra instead of Mahārāshtra. */
const names = new Map(iso31662.map(({ code, name }) => [code, name.normalize('NFD').replaceAll('\u0304', '').normalize('NFC')]));

/**
 * Looks an IP address up in the local GeoIP data. The address is not sent anywhere or kept.
 * @returns {{ country: string, region: string }} Empty strings when unknown
 */
function locate(ip) {
  const place = ip ? geoip.lookup(ip) : null;
  return { country: place?.country || '', region: place?.region || '' };
}

function regionName(country, region) {
  if (!region) return 'Unknown region';
  const code = `${country}-${region}`;
  return names.get(code) || names.get(RENAMED[code]) || `Region ${region}`;
}

/**
 * Groups totals per region into countries, most requests first.
 * @param {Iterable<{ country: string, region: string, requests: number, errors: number, bytesOut: number }>} rows
 */
function groupLocations(rows) {
  const countries = new Map();
  for (const { country, region, ...totals } of [...rows].sort((a, b) => b.requests - a.requests)) {
    if (!countries.has(country)) countries.set(country, { country, requests: 0, errors: 0, bytesOut: 0, regions: new Map() });
    const entry = countries.get(country);
    addTotals(entry, totals);
    if (!country) continue;
    const name = entry.regions.size < MAX_REGIONS ? regionName(country, region) : 'Other regions';
    if (!entry.regions.has(name)) entry.regions.set(name, { name, requests: 0, errors: 0, bytesOut: 0 });
    addTotals(entry.regions.get(name), totals);
  }
  return [...countries.values()].map((entry) => ({ ...entry, regions: [...entry.regions.values()] })).sort((a, b) => b.requests - a.requests);
}

function addTotals(target, { requests, errors, bytesOut }) {
  target.requests += requests;
  target.errors += errors;
  target.bytesOut += bytesOut;
}

module.exports = { locate, groupLocations };
