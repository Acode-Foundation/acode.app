import { buildRegex, matches, parseExtensions, readExtensions } from '../../client/pages/admin/extensions';

const { validateModeRegex } = require('../../server/lib/modeRegex');

it.each([[['csv']], [['kt', 'kts']], [['c++', 'd.ts', 'Makefile', 'x-y']]])('keeps %j when it becomes a regex', (extensions) => {
  const regex = buildRegex(extensions);
  expect(parseExtensions(regex)).toEqual(extensions);
  expect(validateModeRegex(regex)).toEqual({ valid: true });
  for (const extension of extensions) expect(matches(regex, extension)).toBe(true);
  expect(matches(regex, 'other')).toBe(false);
});

it('escapes backslashes', () => {
  const regex = buildRegex(['a\\']);
  expect(regex).toBe('^a\\\\$');
  expect(matches(regex, 'a\\')).toBe(true);
});

it.each(['(?:a|b).*', '^a|b$', 'csv', '^(a|b*)$', '^.$', '^()$', ''])('leaves %j to be edited as text', (regex) => {
  expect(parseExtensions(regex)).toBeNull();
});

it('reads typed extensions', () => {
  expect(readExtensions('.kt, kts  c++ (x) ')).toEqual(['kt', 'kts', 'c++']);
  // Phone keyboards start with a capital letter, but the app asks in lower case.
  expect(readExtensions('Csv, TSV')).toEqual(['csv', 'tsv']);
  expect(buildRegex([])).toBe('');
});

it('does not match an invalid regex', () => {
  expect(matches('(', 'a')).toBe(false);
});
