// @vitest-environment jsdom
let watchLive;
let lifecycle;
let sockets;
let onData;
let active;
let param;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  sockets = [];
  active = true;
  param = 'live';
  onData = vi.fn();
  vi.stubGlobal(
    'WebSocket',
    class {
      static OPEN = 1;
      readyState = 0;
      send = vi.fn();
      close = vi.fn();
      constructor(url) {
        this.url = String(url);
        sockets.push(this);
      }
      open() {
        this.readyState = 1;
        this.onopen();
      }
      drop() {
        this.readyState = 3;
        this.onclose();
      }
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, json: async () => ({ polled: true }) })),
  );
  ({ default: watchLive } = await import('../../client/pages/admin/live'));
  lifecycle = new AbortController();
  watchLive({ topic: 'traffic', param: () => param, isActive: () => active, onData, signal: lifecycle.signal });
});
afterEach(() => {
  lifecycle.abort();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const push = (socket, data, pushedParam = param) => socket.onmessage({ data: JSON.stringify({ topic: 'traffic', param: pushedParam, data }) });
const lastWatch = (socket) => JSON.parse(socket.send.mock.calls.at(-1)[0]).watch;

it('watches what is on screen over one socket and ignores a range that was left', async () => {
  await vi.advanceTimersByTimeAsync(1000);
  expect(sockets).toHaveLength(1);
  expect(sockets[0].url).toMatch(/^ws:.*\/api\/admin\/live$/);
  sockets[0].open();
  expect(lastWatch(sockets[0])).toEqual([{ topic: 'traffic', param: 'live' }]);
  push(sockets[0], { value: 1 });
  expect(onData).toHaveBeenCalledWith({ value: 1 });
  param = '24h';
  push(sockets[0], { value: 2 }, 'live');
  expect(onData).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1000);
  expect(lastWatch(sockets[0])).toEqual([{ topic: 'traffic', param: '24h' }]);
  active = false;
  await vi.advanceTimersByTimeAsync(1000);
  expect(lastWatch(sockets[0])).toEqual([]);
  expect(sockets[0].send).toHaveBeenCalledTimes(3);
  expect(fetch).not.toHaveBeenCalled();
});

it('polls while disconnected, reconnects and stops polling', async () => {
  await vi.advanceTimersByTimeAsync(1000);
  sockets[0].drop();
  await vi.advanceTimersByTimeAsync(5000);
  expect(fetch).toHaveBeenCalledWith('/api/admin/live?topic=traffic&param=live');
  expect(onData).toHaveBeenCalledWith({ polled: true });
  expect(sockets.length).toBeGreaterThan(1);
  sockets.at(-1).open();
  expect(lastWatch(sockets.at(-1))).toHaveLength(1);
  fetch.mockClear();
  await vi.advanceTimersByTimeAsync(20000);
  expect(fetch).not.toHaveBeenCalled();
});

it('says that the numbers are old when they can not be polled either, but only to who is on screen', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const onError = vi.fn();
  let visible = true;
  watchLive({ topic: 'traffic', param: () => 'live', isActive: () => visible, onData: vi.fn(), onError, signal: lifecycle.signal });
  fetch.mockImplementation(async () => ({ ok: false, status: 502 }));
  await vi.advanceTimersByTimeAsync(1000);
  sockets[0].drop();
  await vi.advanceTimersByTimeAsync(6000);
  expect(onError).toHaveBeenCalled();
  onError.mockClear();
  fetch.mockImplementation(async () => {
    visible = false;
    throw new TypeError('Failed to fetch');
  });
  await vi.advanceTimersByTimeAsync(6000);
  expect(onError).not.toHaveBeenCalled();
});

it('closes the socket when the admin panel is left', async () => {
  await vi.advanceTimersByTimeAsync(1000);
  sockets[0].open();
  lifecycle.abort();
  expect(sockets[0].close).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60000);
  expect(sockets).toHaveLength(1);
});

it('replaces a connection that went silent and polls until the new one is open', async () => {
  await vi.advanceTimersByTimeAsync(1000);
  sockets[0].open();
  // Any message counts, also one without numbers.
  for (let i = 0; i < 4; i += 1) {
    await vi.advanceTimersByTimeAsync(30000);
    sockets[0].onmessage({ data: '{"alive":true}' });
  }
  expect(sockets).toHaveLength(1);
  expect(onData).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(77000);
  expect(sockets).toHaveLength(2);
  expect(sockets[0].close).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalled();
  sockets[1].open();
  expect(lastWatch(sockets[1])).toHaveLength(1);
  fetch.mockClear();
  sockets[0].onmessage({ data: '{"alive":true}' });
  sockets[0].drop();
  await vi.advanceTimersByTimeAsync(20000);
  expect(sockets).toHaveLength(2);
  expect(fetch).not.toHaveBeenCalled();
});

it('polls when a connection hangs before it opens, and tries again later', async () => {
  await vi.advanceTimersByTimeAsync(10000);
  expect(sockets).toHaveLength(1);
  expect(fetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3000);
  expect(sockets[0].close).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3000);
  expect(sockets).toHaveLength(2);
  // The one that was given up must not count any more.
  sockets[0].open();
  expect(sockets[0].send).not.toHaveBeenCalled();
  sockets[1].open();
  expect(lastWatch(sockets[1])).toHaveLength(1);
  fetch.mockClear();
  await vi.advanceTimersByTimeAsync(20000);
  expect(sockets).toHaveLength(2);
  expect(fetch).not.toHaveBeenCalled();
});

it('polls longer traffic ranges as rarely as the server sends them', async () => {
  param = '30d';
  await vi.advanceTimersByTimeAsync(1000);
  sockets[0].drop();
  await vi.advanceTimersByTimeAsync(295000);
  expect(fetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10000);
  expect(fetch).toHaveBeenCalledOnce();
  param = '24h';
  await vi.advanceTimersByTimeAsync(50000);
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(15000);
  expect(fetch).toHaveBeenCalledTimes(2);
  param = 'live';
  await vi.advanceTimersByTimeAsync(20000);
  expect(fetch.mock.calls.length).toBeGreaterThan(4);
});
