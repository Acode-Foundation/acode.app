import { clearDraft, readDraft, readDraftLogo, removeDraftLogo, saveDraft, saveDraftLogo } from '../../client/lib/sponsorDraft';

let stored;
let cached;

beforeEach(() => {
  stored = new Map();
  cached = new Map();
  vi.stubGlobal('sessionStorage', {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => stored.set(key, value),
    removeItem: (key) => stored.delete(key),
  });
  vi.stubGlobal('caches', {
    open: async () => ({ put: async (url, response) => cached.set(url, response) }),
    match: async (url) => cached.get(url)?.clone(),
    delete: async () => cached.clear(),
  });
});

afterEach(() => vi.unstubAllGlobals());

const logo = () => new File(['logo'], 'logo.png', { type: 'image/png' });

it('keeps the texts and the logo until the payment', async () => {
  saveDraft({ tier: 'gold', name: 'Acme' });
  saveDraft({ email: 'a@example.com' });
  await saveDraftLogo(logo());
  expect(readDraft()).toEqual({ tier: 'gold', name: 'Acme', email: 'a@example.com', logo: 'logo.png', logoId: expect.any(String) });
  const blob = await readDraftLogo();
  expect([blob.type, await blob.text()]).toEqual(['image/png', 'logo']);

  clearDraft();
  expect(readDraft()).toEqual({});
  expect(await readDraftLogo()).toBeNull();
  await vi.waitFor(() => expect(cached.size).toBe(0));
});

it('never uses or deletes the logo of another tab', async () => {
  await saveDraftLogo(logo());
  const other = stored;
  stored = new Map();
  await saveDraftLogo(new File(['second'], 'logo.png', { type: 'image/png' }));
  const mine = stored;

  stored = other;
  expect(await readDraftLogo()).toBeNull();
  await removeDraftLogo();
  stored = mine;
  expect(await (await readDraftLogo()).text()).toBe('second');
});

it('keeps the last logo when an earlier one takes longer to store', async () => {
  let finishFirst;
  const writes = [];
  vi.stubGlobal('caches', {
    ...caches,
    open: async () => ({
      put: async (url, response) => {
        writes.push(url);
        if (writes.length === 1) await new Promise((resolve) => (finishFirst = resolve));
        cached.set(url, response);
      },
    }),
  });
  const first = saveDraftLogo(logo());
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  const skipped = saveDraftLogo(new File(['second'], 'second.png', { type: 'image/png' }));
  const last = saveDraftLogo(new File(['third'], 'third.png', { type: 'image/png' }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  finishFirst();
  await Promise.all([first, skipped, last]);
  expect(readDraft().logo).toBe('third.png');
  expect(await (await readDraftLogo()).text()).toBe('third');
  expect(writes).toHaveLength(2);
});

it('leaves nothing behind when a logo is removed while it is stored', async () => {
  const saved = saveDraftLogo(logo());
  await Promise.all([saved, removeDraftLogo()]);
  expect(cached.size).toBe(0);
});

it('forgets a removed logo but keeps the texts', async () => {
  saveDraft({ name: 'Acme' });
  await saveDraftLogo(logo());
  await removeDraftLogo();
  expect(readDraft()).toEqual({ name: 'Acme', logo: '', logoId: '' });
  expect(await readDraftLogo()).toBeNull();
});

it('works without storage and with a damaged draft', async () => {
  stored.set('acode-sponsor-draft', '{');
  expect(readDraft()).toEqual({});
  vi.stubGlobal('sessionStorage', undefined);
  vi.stubGlobal('caches', undefined);
  saveDraft({ name: 'Acme' });
  await saveDraftLogo(logo());
  expect(readDraft()).toEqual({});
  expect(await readDraftLogo()).toBeNull();
  expect(clearDraft).not.toThrow();
});
