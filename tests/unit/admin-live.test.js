import http from 'node:http';
import { WebSocket } from 'ws';
import { createAdminLive } from '../../server/lib/adminLive';

let server;
let live;
let port;
let value;
let role;
const read = vi.fn(async (param) => (param === 'bad' ? null : { value, param }));
const sockets = [];

beforeEach(async () => {
  value = 1;
  role = { isAdmin: true };
  read.mockClear();
  live = createAdminLive({
    topics: { numbers: { interval: () => 200, read } },
    authenticate: async (req) => (req.cookies.token === 'admin' ? role : null),
  });
  server = http.createServer({ shouldUpgradeCallback: live.shouldUpgrade }, (_req, res) => res.end('plain'));
  server.on('upgrade', live.handleUpgrade);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ({ port } = server.address());
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const socket of live.wss.clients) socket.terminate();
  await new Promise((resolve) => server.close(resolve));
});

function connect({ token = 'admin', origin = `http://127.0.0.1:${port}`, path = '/api/admin/live' } = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { origin, headers: { Cookie: `token=${token}` } });
  sockets.push(socket);
  socket.messages = [];
  socket.on('message', (data) => socket.messages.push(JSON.parse(data)));
  return new Promise((resolve, reject) => {
    socket.on('open', () => resolve(socket));
    socket.on('error', reject);
  });
}
const watch = (socket, ...list) => socket.send(JSON.stringify({ watch: list }));

it('accepts signed-in admins on our own pages only', async () => {
  await connect();
  await expect(connect({ token: 'someone' })).rejects.toThrow('401');
  await expect(connect({ origin: 'https://evil.example' })).rejects.toThrow('403');
  await expect(connect({ origin: null })).rejects.toThrow('403');
  role = { isAdmin: false };
  await expect(connect()).rejects.toThrow('401');
  expect(live.wss.clients.size).toBe(1);
});

it('closes its connections when the worker stops, so that pages connect to another one', async () => {
  const socket = await connect();
  const closed = new Promise((resolve) => socket.on('close', resolve));
  await live.close();
  expect(await closed).toBe(1012);
  expect(live.wss.clients.size).toBe(0);
  await expect(connect()).rejects.toThrow('503');
});

it('answers other upgrade requests as plain HTTP', async () => {
  const body = await new Promise((resolve, reject) => {
    const request = http.get({ port, host: '127.0.0.1', path: '/plugins', headers: { Connection: 'Upgrade', Upgrade: 'h2c' } }, (res) => {
      let text = '';
      res.on('data', (data) => {
        text += data;
      });
      res.on('end', () => resolve(text));
    });
    request.on('error', reject);
  });
  expect(body).toBe('plain');
});

it('sends numbers at once and again only when they change', async () => {
  const socket = await connect();
  watch(socket, { topic: 'numbers', param: 'a' });
  await vi.waitFor(() => expect(socket.messages).toEqual([{ topic: 'numbers', param: 'a', data: { value: 1, param: 'a' } }]));
  await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(1), 3000);
  expect(socket.messages).toHaveLength(1);
  value = 2;
  await vi.waitFor(() => expect(socket.messages.at(-1).data.value).toBe(2), 3000);
  // A second admin panel shares the reading and still gets its first numbers.
  const other = await connect();
  watch(other, { topic: 'numbers', param: 'a' });
  await vi.waitFor(() => expect(other.messages).toHaveLength(1));
});

it('stops reading when nobody watches', async () => {
  const socket = await connect();
  watch(socket, { topic: 'numbers' });
  await vi.waitFor(() => expect(socket.messages).toHaveLength(1));
  watch(socket);
  await new Promise((resolve) => setTimeout(resolve, 100));
  read.mockClear();
  await new Promise((resolve) => setTimeout(resolve, 1300));
  expect(read).not.toHaveBeenCalled();
});

it.each(['not json', '{}', 'null', '{"watch":[{"topic":"constructor"}]}', '{"watch":[{"topic":"numbers","param":1}]}'])(
  'closes on an invalid message: %s',
  async (message) => {
    const socket = await connect();
    const closed = new Promise((resolve) => socket.on('close', resolve));
    socket.send(message);
    expect(await closed).toBe(1008);
  },
);

it('disconnects after sign-out or losing the admin role', async () => {
  const socket = await connect();
  const closed = new Promise((resolve) => socket.on('close', resolve));
  await live.checkSessions();
  expect(socket.readyState).toBe(WebSocket.OPEN);
  role = null;
  await live.checkSessions();
  expect(await closed).toBe(4401);
});

it('sends a message with each ping, because a page cannot see pings', async () => {
  const socket = await connect();
  live.ping();
  await vi.waitFor(() => expect(socket.messages).toEqual([{ alive: true }]));
  const [client] = live.wss.clients;
  await vi.waitFor(() => expect(client.alive).toBe(true));
  // No answer to the last ping: the connection is dead.
  client.alive = false;
  const closed = new Promise((resolve) => socket.on('close', resolve));
  live.ping();
  await closed;
});
