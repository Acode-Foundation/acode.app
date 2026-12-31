import fs from 'node:fs';
import vm from 'node:vm';
import { Router } from 'express';
import escapeHtml from '../../server/lib/escapeHtml';
import loadNotifyByEmail from './fixtures/loadNotifyByEmail';

const source = fs.readFileSync(new URL('../../server/apis/comment.js', import.meta.url), 'utf8');
const reviewLimiter = (_req, _res, next) => next();

it.each([
  [null, 401, 'Unauthorized'],
  ['web', 403, 'Write your review in the Acode app.'],
  ['api_key', 403, 'Write your review in the Acode app.'],
  ['app', 200, 'Comment added'],
])('enforces the review write rule for a %s session', async (authType, status, message) => {
  const review = { id: 3, comment: 'Works well', vote: 1 };
  const plugin = { get: vi.fn().mockResolvedValue([{ name: 'Example' }]) };
  const comment = {
    PLUGIN_ID: 'plugin_id',
    USER_ID: 'user_id',
    COMMENT: 'comment',
    VOTE: 'vote',
    get: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([review]),
    isValidVote: (vote) => vote === 1,
    getVoteString: () => 'up',
    insert: vi.fn(),
  };
  const sendEmail = vi.fn();
  const dependencies = {
    express: { Router },
    '../lib/helpers': { getLoggedInUser: async () => authType && { id: 7, authType } },
    '../lib/pluginReview': {},
    '../lib/log': () => ({ error() {} }),
    '../entities/plugin': plugin,
    '../entities/comment': comment,
    '../entities/user': {},
    '../lib/notifyByEmail': sendEmail,
    '../lib/rateLimits': { reviewLimiter },
    './plugin': { escapeHtml },
  };
  const module = { exports: {} };
  vm.runInNewContext(source, { module, require: (name) => dependencies[name] });
  const response = await new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      send(body) {
        resolve([this.statusCode, body]);
      },
    };
    module.exports.handle({ method: 'POST', url: '/', body: { plugin_id: 'example', comment: review.comment, vote: review.vote } }, res, reject);
  });
  if (authType === 'app') {
    expect(response).toEqual([status, { message, ...review }]);
    expect(comment.insert).toHaveBeenCalledExactlyOnceWith(['plugin_id', 'example'], ['user_id', 7], ['comment', review.comment], ['vote', 1]);
    expect(sendEmail).toHaveBeenCalledOnce();
  } else {
    expect(response).toEqual([status, { error: message }]);
    expect(plugin.get).not.toHaveBeenCalled();
    expect(comment.insert).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  }
});

it('returns all review fields from the single-comment route through the real entity overload', async () => {
  const row = { id: 42, user_id: 7, comment: 'Useful', vote: 1, updated_at: '2026-11-14 12:00:00', author_reply: 'Thank you', name: 'Sam' };
  const all = vi.fn(() => [row]);
  const db = { exec: vi.fn(), prepare: vi.fn(() => ({ reader: true, all })) };
  const load = (file, dependencies) => {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(new URL(file, import.meta.url), 'utf8'), {
      module,
      require(name) {
        if (!(name in dependencies)) throw new Error(`Unmocked dependency: ${name}`);
        return dependencies[name];
      },
    });
    return module.exports;
  };
  const Entity = load('../../server/entities/entity.js', { '../lib/db': db, '../lib/log': () => ({ error() {} }) });
  const comment = load('../../server/entities/comment.js', { './entity': Entity });
  const router = load('../../server/apis/comment.js', {
    express: { Router },
    '../lib/helpers': { getWebLoggedInUser: async () => null },
    '../lib/pluginReview': {},
    '../lib/log': () => ({ error() {} }),
    '../entities/plugin': { get: async () => [] },
    '../entities/comment': comment,
    '../entities/user': {},
    '../lib/notifyByEmail': () => {},
    '../lib/rateLimits': { reviewLimiter },
    './plugin': { escapeHtml },
  });
  const res = { send: vi.fn(), status: vi.fn() };
  await router.stack.find((layer) => layer.route?.path === '/:id').route.stack[0].handle({ params: { id: '42' }, query: {} }, res);
  expect(res.send).toHaveBeenCalledWith(row);
  const sql = db.prepare.mock.calls[0][0];
  for (const field of ['comment', 'vote', 'updated_at', 'user_id']) expect(sql).toContain(`c.${field}`);
  expect(sql).toContain("IFNULL(author_reply, '') AS author_reply");
  expect(sql).toContain('u.[name]');
  expect(sql).toMatch(/WHERE\s+\(id = \?/);
  expect(all.mock.calls[0][0]).toBe('42');
});

it.each([
  [' \t\r\n\u00a0\u2003\ufeff ', -1, false, 400, 'Comment is required for downvote'],
  [' \t\r\n\u00a0\u2003\ufeff ', 0, true, 400, 'Comment is required'],
  [' \t\r\n\u00a0\u2003\ufeff ', 1, false, 200, ''],
  [' \t\r\n\u00a0\u2003\ufeff ', 1, true, 200, ''],
  [' \n Useful\nreview \u00a0', -1, false, 200, 'Useful\nreview'],
  [' \n Updated review \u00a0', 0, true, 200, 'Updated review'],
  [null, 1, false, 400, 'Comment must be text'],
  [['Review'], 1, false, 400, 'Comment must be text'],
])('normalizes review text %j with vote %s (existing=%s)', async (text, vote, existing, status, expected) => {
  const comment = {
    ID: 'id',
    PLUGIN_ID: 'plugin_id',
    USER_ID: 'user_id',
    COMMENT: 'comment',
    VOTE: 'vote',
    VOTE_DOWN: -1,
    VOTE_NULL: 0,
    get: vi
      .fn()
      .mockResolvedValueOnce(existing ? [{ id: 3, comment: 'Old review', vote }] : [])
      .mockResolvedValue([{ id: 3 }]),
    isValidVote: (value) => [-1, 0, 1].includes(value),
    getVoteString: () => 'up',
    insert: vi.fn(),
    update: vi.fn(),
  };
  const sendEmail = vi.fn();
  const dependencies = {
    express: { Router },
    '../lib/helpers': { getLoggedInUser: async () => ({ id: 7, authType: 'app' }) },
    '../lib/pluginReview': {},
    '../lib/log': () => ({ error() {} }),
    '../entities/plugin': { get: async () => [{ name: 'Example' }] },
    '../entities/comment': comment,
    '../entities/user': {},
    '../lib/notifyByEmail': sendEmail,
    '../lib/rateLimits': { reviewLimiter },
    './plugin': { escapeHtml },
  };
  const module = { exports: {} };
  vm.runInNewContext(source, { module, require: (name) => dependencies[name] });
  const res = {
    statusCode: 200,
    send: vi.fn(),
    status(code) {
      this.statusCode = code;
      return this;
    },
  };
  await module.exports.stack
    .find((layer) => layer.route?.path === '/' && layer.route.methods.post)
    .route.stack.at(-1)
    .handle({ body: { plugin_id: 'example', comment: text, vote } }, res);
  expect(res.statusCode).toBe(status);
  if (status === 400) {
    expect(res.send).toHaveBeenCalledWith({ error: expected });
    expect(comment.insert).not.toHaveBeenCalled();
    expect(comment.update).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  } else {
    expect(res.send).toHaveBeenCalledWith(expect.objectContaining({ comment: expected, vote }));
    if (existing) expect(comment.update).toHaveBeenCalledWith([['comment', expected]], ['id', 3]);
    else expect(comment.insert).toHaveBeenCalledWith(['plugin_id', 'example'], ['user_id', 7], ['comment', expected], ['vote', vote]);
  }
});

it.each([
  ['new review', '/', null, 'Comment added', 'New review for your Acode plugin - Example.'],
  ['updated review', '/', { id: 3, comment: 'Old review', vote: 1 }, 'Comment updated', 'Review update for your Acode plugin - Example.'],
  ['reply', '/:commentId/reply', { id: 3, user_id: 8 }, 'Reply updated successfully', 'Reply to your comment on Acode plugin - Example.'],
])('only logs a refused email about a %s', async (_name, routePath, existing, message, subject) => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const sendEmail = vi.fn().mockRejectedValue(Object.assign(new Error('Refused'), { code: 'EENVELOPE' }));
  const user = { id: 7, authType: 'app' };
  const dependencies = {
    express: { Router },
    '../lib/helpers': { getLoggedInUser: async () => user, getWebLoggedInUser: async () => user },
    '../lib/pluginReview': {},
    '../entities/plugin': { get: async () => [{ name: 'Example', user_id: 7 }] },
    '../entities/comment': {
      get: vi
        .fn()
        .mockResolvedValueOnce(existing ? [existing] : [])
        .mockResolvedValue([{ id: 3 }]),
      isValidVote: () => true,
      getVoteString: () => 'up',
      insert: vi.fn(),
      update: vi.fn(),
    },
    '../entities/user': { get: async () => [{ name: 'Sam', email: 'sam@example.com' }] },
    '../lib/log': () => ({ error() {} }),
    '../lib/notifyByEmail': loadNotifyByEmail(sendEmail),
    '../lib/rateLimits': { reviewLimiter },
    './plugin': { escapeHtml },
  };
  const module = { exports: {} };
  vm.runInNewContext(source, { module, require: (name) => dependencies[name] });
  const res = { send: vi.fn(), status: vi.fn(() => res) };
  const { route } = module.exports.stack.find((layer) => layer.route?.path === routePath && layer.route.methods.post);
  expect(route.stack[0].handle).toBe(reviewLimiter);
  await route.stack.at(-1).handle({ params: { commentId: '3' }, body: { plugin_id: 'example', comment: 'Useful', vote: 1, reply: 'Thanks' } }, res);
  await vi.waitFor(() =>
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`Email not sent  subject="${subject}" error=EENVELOPE`)),
  );
  expect(sendEmail).toHaveBeenCalledOnce();
  expect(res.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message }));
  expect(res.status).not.toHaveBeenCalled();
  log.mockRestore();
});

describe('emails about reviews', () => {
  const markup = `<a href="https://evil.example">Tom & 'Co'</a>`;
  const escaped = '&lt;a href=&quot;https://evil.example&quot;&gt;Tom &amp; &#39;Co&#39;&lt;/a&gt;';

  async function post(routePath, body, existing) {
    const { comment, res, sendEmail } = await request(routePath, body, existing);
    expect(res.status).not.toHaveBeenCalled();
    expect(sendEmail).toHaveBeenCalledOnce();
    return { comment, answer: res.send.mock.calls[0][0], message: sendEmail.mock.calls[0][3] };
  }

  async function request(routePath, body, existing) {
    const loggedInUser = { id: 7, name: markup, authType: 'app' };
    const comment = {
      ID: 'id',
      PLUGIN_ID: 'plugin_id',
      USER_ID: 'user_id',
      COMMENT: 'comment',
      VOTE: 'vote',
      AUTHOR_REPLY: 'author_reply',
      VOTE_DOWN: -1,
      VOTE_NULL: 0,
      get: vi
        .fn()
        .mockResolvedValueOnce(existing ? [existing] : [])
        .mockResolvedValue([{ id: 3 }]),
      isValidVote: () => true,
      getVoteString: (vote) => (vote === 1 ? 'up' : 'down'),
      insert: vi.fn(),
      update: vi.fn(),
    };
    const sendEmail = vi.fn();
    const dependencies = {
      express: { Router },
      '../lib/helpers': { getLoggedInUser: async () => loggedInUser, getWebLoggedInUser: async () => loggedInUser },
      '../lib/pluginReview': {},
      '../entities/plugin': { get: async () => [{ name: 'Example', user_id: 7 }] },
      '../entities/comment': comment,
      '../entities/user': { get: async () => [{ name: 'Sam', email: 'sam@example.com' }] },
      '../lib/log': () => ({ error() {} }),
      '../lib/notifyByEmail': sendEmail,
      '../lib/rateLimits': { reviewLimiter },
      './plugin': { escapeHtml },
    };
    const module = { exports: {} };
    vm.runInNewContext(source, { module, require: (name) => dependencies[name] });
    const res = { send: vi.fn(), status: vi.fn(() => res) };
    const { route } = module.exports.stack.find((layer) => layer.route?.path === routePath && layer.route.methods.post);
    await route.stack.at(-1).handle({ params: { commentId: '3' }, body }, res);
    return { comment, res, sendEmail };
  }

  it('escapes the name and the comment of a new review', async () => {
    const { comment, answer, message } = await post('/', { plugin_id: 'example', comment: markup, vote: 1 });
    expect(message).toContain(`<td>${escaped} voted up</td>`);
    expect(message).toContain(`<td>${escaped} commented: ${escaped}</td>`);
    expect(message).not.toContain('<a');
    expect(comment.insert).toHaveBeenCalledExactlyOnceWith(['plugin_id', 'example'], ['user_id', 7], ['comment', markup], ['vote', 1]);
    expect(answer).toEqual({ message: 'Comment added', id: 3, comment: markup, vote: 1 });
  });

  it('escapes the name and the comment of an updated review', async () => {
    const { comment, answer, message } = await post(
      '/',
      { plugin_id: 'example', comment: markup, vote: 1 },
      { id: 3, comment: 'Old review', vote: -1 },
    );
    expect(message).toContain(`<td>${escaped} changed vote from down to up</td>`);
    expect(message).toContain(`<td>${escaped} updated comment to: ${escaped}</td>`);
    expect(message).not.toContain('<a');
    expect(comment.update).toHaveBeenCalledExactlyOnceWith(
      [
        ['vote', 1],
        ['comment', markup],
      ],
      ['id', 3],
    );
    expect(answer).toEqual({ message: 'Comment updated', id: 3, comment: markup, vote: 1 });
  });

  it.each([
    [markup, escaped],
    ['Thanks', 'Thanks'],
  ])('escapes the reply %j', async (reply, text) => {
    const { comment, answer, message } = await post('/:commentId/reply', { reply }, { id: 3, user_id: 8 });
    expect(message).toBe(`<p>${text}</p>`);
    expect(comment.update).toHaveBeenCalledExactlyOnceWith(['author_reply', reply], ['id', '3']);
    expect(answer).toEqual({ message: 'Reply updated successfully' });
  });

  // A request without a body has no reply. It would be left out of the update, and "undefined" would be emailed.
  it.each([[undefined], [null], [5], [[markup]], [{ text: markup }]])('refuses the reply %j, which is not text', async (reply) => {
    const { comment, res, sendEmail } = await request('/:commentId/reply', reply === undefined ? {} : { reply }, { id: 3, user_id: 8 });
    expect(res.status).toHaveBeenCalledExactlyOnceWith(400);
    expect(res.send).toHaveBeenCalledExactlyOnceWith({ error: 'Reply must be text' });
    expect(comment.update).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
