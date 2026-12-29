import loadNotifyByEmail from './fixtures/loadNotifyByEmail';

const EMAIL = ['dev@example.com', 'Dev', 'Plugin Approved', '<p>Hello</p>'];

afterEach(() => vi.restoreAllMocks());

it('sends the email at once', async () => {
  const sendEmail = vi.fn().mockResolvedValue();
  const sent = loadNotifyByEmail(sendEmail)(...EMAIL);
  expect(sendEmail).toHaveBeenCalledExactlyOnceWith(...EMAIL);
  await sent;
});

it.each([
  // Providers often quote the recipient in the error text.
  [Object.assign(new Error('550 <dev@example.com>: mailbox unavailable'), { code: 'EENVELOPE', responseCode: 550 }), '"EENVELOPE 550"'],
  [Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNECTION' }), 'ECONNECTION'],
  [new Error('Lost'), '"unknown error"'],
  [undefined, '"unknown error"'],
])('only logs a refused email, by its subject and without the address (%s)', async (refusal, reason) => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await expect(loadNotifyByEmail(vi.fn().mockRejectedValue(refusal))(...EMAIL)).resolves.toBeUndefined();
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`Email not sent  subject="Plugin Approved" error=${reason}`));
  expect(log.mock.calls[0][0]).not.toContain('example.com');
});
