import { TIER_ORDER } from '../../shared/sponsorTiers';

function tierRank(sponsor) {
  const rank = TIER_ORDER.indexOf(sponsor.tier);
  return rank < 0 ? TIER_ORDER.length : rank;
}

/** For sponsors without a logo. Emojis are left out, because half of one shows as a question mark. */
export function sponsorInitials(name) {
  const letters = name.split(/\s+/).map((word) => word.match(/[\p{L}\p{N}]/u)?.[0] ?? '');
  return letters.join('').slice(0, 2).toUpperCase() || '#';
}

/** The most expired rows the API returns. Every renewal is one, so there are more rows than sponsors. */
const EXPIRED_ROWS = 100;

export function mergeSponsors(
  activeSponsors,
  expiredSponsors,
  { totalLimit = Number.POSITIVE_INFINITY, expiredLimit = Number.POSITIVE_INFINITY } = {},
) {
  const active = Array.isArray(activeSponsors) ? activeSponsors.map((sponsor) => ({ ...sponsor, expired: false })) : [];
  const seen = new Set(active.map((sponsor) => String(sponsor.id)));
  // Who sponsors again isn't a previous sponsor, and who did so more than once is only one.
  const nameOf = ({ name }) => name?.trim().toLowerCase();
  const names = new Set(active.map(nameOf).filter(Boolean));
  // The API supplies expired sponsors by latest expiry; preserve that order, so that the latest one stays.
  const expired = [];
  for (const sponsor of Array.isArray(expiredSponsors) ? expiredSponsors : []) {
    const name = nameOf(sponsor);
    if (seen.has(String(sponsor.id)) || names.has(name)) continue;
    if (name) names.add(name);
    expired.push({ ...sponsor, expired: true });
  }
  active.sort((a, b) => tierRank(a) - tierRank(b));
  return [...active, ...expired.slice(0, expiredLimit)].slice(0, totalLimit);
}

export async function fetchSponsorMix({ totalLimit = Number.POSITIVE_INFINITY, expiredLimit = 12 } = {}) {
  let activeSponsors = [];
  try {
    const response = await fetch('/api/sponsors');
    if (response.ok) activeSponsors = await response.json();
  } catch {
    return [];
  }

  if (!Array.isArray(activeSponsors)) return [];
  if (activeSponsors.length >= totalLimit) return mergeSponsors(activeSponsors, [], { totalLimit });

  const remaining = Number.isFinite(totalLimit) ? totalLimit - activeSponsors.length : expiredLimit;
  if (Math.min(expiredLimit, remaining) <= 0) return mergeSponsors(activeSponsors, [], { totalLimit });

  let expiredSponsors = [];
  try {
    const response = await fetch(`/api/sponsors?scope=expired&limit=${EXPIRED_ROWS}`);
    if (response.ok) expiredSponsors = await response.json();
  } catch {
    // Active sponsors remain usable when the presentation-only fallback fails.
  }

  return mergeSponsors(activeSponsors, expiredSponsors, { totalLimit, expiredLimit });
}
