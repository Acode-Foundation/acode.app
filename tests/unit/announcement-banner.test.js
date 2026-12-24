// @vitest-environment jsdom
import AnnouncementBanner from '../../client/components/announcementBanner';

const promotions = ['a', 'b'].map((id) => ({ id, url: `https://go.acode.app/p/${id}`, icon: '', label: id, link_text: id }));
const impressions = () => fetch.mock.calls.filter(([url]) => url === '/api/promotions/impressions').map(([, { body }]) => JSON.parse(body).id);
let hidden;

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  sessionStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, json: async () => promotions })),
  );
});
afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('counts each promotion once as the banner rotates through it', async () => {
  document.body.append(AnnouncementBanner());
  await vi.advanceTimersByTimeAsync(0);
  expect(impressions()).toEqual(['a']);
  await vi.advanceTimersByTimeAsync(8400);
  expect(impressions()).toEqual(['a', 'b']);
  await vi.advanceTimersByTimeAsync(30000);
  expect(impressions()).toEqual(['a', 'b']);
});

it('waits for a background tab to be opened, and counts nothing once closed', async () => {
  hidden = true;
  document.body.append(AnnouncementBanner());
  await vi.advanceTimersByTimeAsync(20000);
  expect(impressions()).toEqual([]);
  hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  expect(impressions()).toEqual(['a']);
  document.querySelector('.announcement-banner__close').click();
  await vi.advanceTimersByTimeAsync(20000);
  expect(impressions()).toEqual(['a']);
});
