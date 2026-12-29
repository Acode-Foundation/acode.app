const { NO_PASSWORD, comparePassword, hashPassword, isOutdated, isValidPassword } = require('../../server/password');

const OLD_HASH = '5e884898da28047151d0e56f8dc6292773603d0d6aabbdd62a11ef721d1542d8'; // SHA-256 of `password`

describe('hashPassword', () => {
  it('gives each password its own salt, and matches only the same password', async () => {
    const [first, second] = await Promise.all([hashPassword('pässwörd 🔑'), hashPassword('pässwörd 🔑')]);
    expect(first).toMatch(/^scrypt\$16384\$8\$5\$[\w-]{22}\$[\w-]{43}$/);
    expect(first).not.toBe(second);
    expect(await comparePassword('pässwörd 🔑', first)).toBe(true);
    expect(await comparePassword('pässwörd', first)).toBe(false);
    expect(isOutdated(first)).toBe(false);
  });
});

describe('comparePassword', () => {
  it('still accepts passwords that were saved as SHA-256', async () => {
    expect(await comparePassword('password', OLD_HASH)).toBe(true);
    expect(await comparePassword('Password', OLD_HASH)).toBe(false);
    expect(await comparePassword(OLD_HASH, OLD_HASH)).toBe(false);
    expect(isOutdated(OLD_HASH)).toBe(true);
  });

  it('checks a hash with the cost it was saved with', async () => {
    const saved = 'scrypt$1024$8$1$TmFDbA$J7QYxnTHadElAfux9TusMt9lFMDyjQQ4crFIs0iWGnk';
    expect(await comparePassword('password', saved)).toBe(true);
    expect(isOutdated(saved)).toBe(true);
  });

  it.each([NO_PASSWORD, '', 'scrypt$', 'scrypt$16384$8$5$salt$', null, undefined])('matches nothing if %j is saved', async (saved) => {
    for (const password of [saved, '', 'password', NO_PASSWORD]) expect(await comparePassword(password, saved)).toBe(false);
  });

  it.each([123, ['password'], {}, null, undefined])('refuses %j as a password', async (password) => {
    expect(await comparePassword(password, OLD_HASH)).toBe(false);
  });
});

describe('isValidPassword', () => {
  it('rejects empty, whitespace-only, and short passwords', () => {
    expect(isValidPassword('')).toBe(false);
    expect(isValidPassword('      ')).toBe(false);
    expect(isValidPassword('abc12')).toBe(false);
  });

  it('accepts passwords with at least six non-whitespace characters', () => {
    expect(isValidPassword('abc123')).toBe(true);
    expect(isValidPassword('  abc123  ')).toBe(true);
  });
});
