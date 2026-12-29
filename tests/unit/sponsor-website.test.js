// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformFromAstSync, transformSync, types } from '@babel/core';
import tag from 'html-tag-js';
import { sponsorInitials } from '../../client/lib/sponsors';
import { safeSponsorWebsite } from '../../shared/sponsorWebsite';

const [profile, ...cards] = [
  ['user', 'ProfileWebsite'],
  ['sponsors', 'SponsorCard'],
  ['sponsors', 'PreviousSponsor'],
  ['home', 'renderSponsorCard'],
].map(([page, component]) => {
  const { ast } = transformSync(fs.readFileSync(`client/pages/${page}/index.js`, 'utf8'), {
    ast: true,
    code: false,
    configFile: false,
    babelrc: false,
    plugins: ['html-tag-js/jsx/syntax-parser.js'],
  });
  // The components of the page and what they use, without its imports.
  const declarations = ast.program.body.filter(
    (node) => node.type === 'FunctionDeclaration' || node.declarations?.every(({ id }) => id.name.startsWith('WITH_')),
  );
  const { code } = transformFromAstSync(types.file(types.program(declarations)), undefined, {
    configFile: false,
    babelrc: false,
    plugins: ['html-tag-js/jsx/jsx-to-tag.js'],
  });
  return [`${page} ${component}`, vm.runInNewContext(`${code}\n${component}`, { tag, safeSponsorWebsite, sponsorInitials })];
});

it.each([
  ['example.com/path', 'https://example.com/path'],
  ['example.com:8080/path', 'https://example.com:8080/path'],
  ['localhost:8080/path', 'https://localhost:8080/path'],
  ['LOCALHOST:8080/path', 'https://localhost:8080/path'],
  ['127.0.0.1:8080/path', 'https://127.0.0.1:8080/path'],
  ['[::1]:8080/path', 'https://[::1]:8080/path'],
  ['example.com:99999/path', ''],
  ['example.com:8080@attacker.test/path', ''],
  ['javascript:8080/path', ''],
  ['data:8080/path', ''],
  ['example.:8080/path', ''],
  ['.example:8080/path', 'https://.example:8080/path'],
  [' HTTPS://EXAMPLE.COM/path ', 'https://example.com/path'],
  ['http://example.com:8080/path', 'http://example.com:8080/path'],
  ['//example.com/path', 'https://example.com/path'],
  ['https://acode.app@evil.example', ''],
  ['http://user:password@evil.example', ''],
  ['//acode.app@evil.example', ''],
  ['acode.app@evil.example', ''],
  ['https://%61code.app@evil.example', ''],
  ['https://:password@evil.example', ''],
  ['https://example.com/@user?email=user@example.com', 'https://example.com/@user?email=user@example.com'],
  ['javascript:alert(1)', ''],
  ['java\tscript:alert(1)', ''],
  ['java\nscript:alert(1)', ''],
  ['data:text/html,test', ''],
  ['https://', ''],
  ['https:\\example.com', ''],
  [null, ''],
])('normalizes only safe HTTP sponsor websites (%s)', (value, expected) => {
  expect(safeSponsorWebsite(value)).toBe(expected);
});

it('handles repeated-dot input without a host-port match', () => {
  const value = '!.'.repeat(32768);
  expect(safeSponsorWebsite(value)).toBe(new URL(`https://${value}`).href);
});

it.each(cards)('never renders unsafe stored website links in %s', (_page, render) => {
  for (const website of [
    'javascript:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,test',
    'https://acode.app@evil.example',
    '//user:password@evil.example',
  ]) {
    const card = render({ id: 1, name: 'Sponsor', tier: 'gold', website });
    expect(card.matches('a')).toBe(false);
    expect(card.querySelector('a')).toBeNull();
  }
  const card = render({ id: 1, name: 'Sponsor', tier: 'gold', website: 'example.com:8080/path' });
  const links = card.matches('a') ? [card] : [...card.querySelectorAll('a')];
  expect(links.length).toBeGreaterThan(0);
  for (const link of links) expect(link.getAttribute('href')).toBe('https://example.com:8080/path');
});

it('links the website of a profile only if it is a web address', () => {
  const [, render] = profile;
  for (const website of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,test', null, undefined, ''])
    expect(render({ website })).toBe('');
  const link = render({ website: 'https://john.dev/' });
  expect(link.getAttribute('href')).toBe('https://john.dev/');
  expect(link.textContent.trim()).toBe('john.dev');
  expect(render({ website: 'john.dev' }).getAttribute('href')).toBe('https://john.dev/');
});

describe('storing the website of a profile', () => {
  const load = (file, dependencies, globals) => {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), { module, process: { env: {} }, require: (name) => dependencies[name] ?? {}, ...globals });
    return module.exports;
  };

  it.each([
    ['https://john.dev', 200, 'https://john.dev/'],
    ['john.dev', 200, 'https://john.dev/'],
    ['', 200, ''],
    [undefined, 200, ''],
    ['javascript:alert(1)', 400],
    [['javascript:alert(1)'], 400],
  ])('answers to %j with %i', async (website, status, stored) => {
    const update = vi.fn();
    const routes = {};
    const router = new Proxy(
      {},
      {
        get:
          (_target, method) =>
          (path, ...handlers) => {
            routes[`${String(method)} ${path}`] = handlers.at(-1);
          },
      },
    );
    load('server/apis/user.js', {
      express: { Router: () => router },
      '../lib/helpers': { getWebLoggedInUser: async () => ({ id: 1, email: 'dev@example.com' }) },
      '../entities/user': { WEBSITE: 'website', update },
      '../lib/log': () => ({ debug() {}, error() {} }),
      '../../shared/sponsorWebsite': { safeSponsorWebsite },
    });
    const res = { statusCode: 200, status: vi.fn((code) => Object.assign(res, { statusCode: code })), send: vi.fn() };
    await routes['put /']({ body: { email: 'dev@example.com', name: 'Dev', website } }, res);
    expect(res.statusCode).toBe(status);
    if (status === 200) expect(update.mock.calls[0][0]).toContainEqual(['website', stored]);
    else expect(update).not.toHaveBeenCalled();
  });

  it.each([
    ['john.dev', 'https://john.dev/'],
    ['javascript:alert(1)', ''],
    [null, ''],
  ])('takes %j from GitHub as %j', async (blog, website) => {
    const answers = { user: { id: 1, login: 'dev', blog }, emails: [{ primary: true, email: 'dev@example.com' }] };
    const fetch = async (url) => ({ json: async () => answers[url.split('/').at(-1)] });
    const { getGitHubUser } = load('server/lib/oauth.js', { '../../shared/sponsorWebsite': { safeSponsorWebsite } }, { fetch });
    expect((await getGitHubUser('fixture')).website).toBe(website);
  });
});
