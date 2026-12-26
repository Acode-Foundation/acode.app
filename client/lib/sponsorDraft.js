/**
 * What was typed on the "Become a sponsor" page, so that signing in, changing the currency or a closed payment doesn't
 * lose it. The texts last as long as the tab. The logo can be too large for the session storage, so it is in a cache.
 * That is shared by all tabs and holds one logo, so a tab only uses it with the id in its own draft.
 * Without storage the form works, but starts empty.
 */
const KEY = 'acode-sponsor-draft';
const CACHE = 'acode-sponsor-draft';
const LOGO = '/sponsor-draft-logo';
const ID = 'X-Draft-Id';

/** Changes of the stored logo wait for each other, or a large one could replace the one chosen after it. */
let lastChange = Promise.resolve();

function changeLogo(change) {
  lastChange = lastChange.then(change).catch(() => {});
  return lastChange;
}

/** @param {{ tier?: string, name?: string, email?: string, website?: string, tagline?: string, logo?: string }} changes `logo` is its file name */
export function saveDraft(changes) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ ...readDraft(), ...changes }));
  } catch {
    /* See above. */
  }
}

/** @returns {Record<string, string>} */
export function readDraft() {
  try {
    const draft = JSON.parse(sessionStorage.getItem(KEY));
    return draft && typeof draft === 'object' ? draft : {};
  } catch {
    return {};
  }
}

/** @param {File} file */
export function saveDraftLogo(file) {
  const logoId = `${Date.now()}-${Math.random()}`;
  saveDraft({ logo: file.name, logoId });
  return changeLogo(async () => {
    // Removed or replaced while it waited.
    if (readDraft().logoId !== logoId) return;
    const cache = await caches.open(CACHE);
    await cache.put(LOGO, new Response(file, { headers: { 'Content-Type': file.type, [ID]: logoId } }));
  });
}

/** @returns {Promise<Blob | null>} */
export async function readDraftLogo() {
  try {
    const response = await storedLogo(readDraft().logoId);
    return response ? await response.blob() : null;
  } catch {
    return null;
  }
}

async function storedLogo(id) {
  const response = await caches.match(LOGO, { cacheName: CACHE });
  return id && response?.headers.get(ID) === id ? response : null;
}

export function removeDraftLogo() {
  const { logoId } = readDraft();
  saveDraft({ logo: '', logoId: '' });
  return changeLogo(async () => {
    if (await storedLogo(logoId)) await caches.delete(CACHE);
  });
}

export function clearDraft() {
  removeDraftLogo();
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* See above. */
  }
}
