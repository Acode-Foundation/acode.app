const { Router } = require('express');
const User = require('../entities/user');
const { consumeEmailCode } = require('../lib/emailCode');
const { getToken, getWebLoggedInUser } = require('../lib/helpers');
const { emailCodeCheckLimiter, passwordChangeLimiter } = require('../lib/rateLimits');
const log = require('../lib/log')('auth');
const { BusyError, comparePassword, isBusy, isValidPassword } = require('../password');

const router = Router();

router.put('/reset', emailCodeCheckLimiter, async (req, res) => {
  try {
    const { otp, password, email } = req.body;

    if (!otp) {
      res.status(400).send({ error: 'Missing OTP' });
      return;
    }

    if (!isValidPassword(password)) {
      res.status(400).send({ error: 'Invalid password' });
      return;
    }

    const [user] = typeof email === 'string' ? await User.get([User.ID], [User.EMAIL, email]) : [];
    // Before the code is used up, because the change needs a hash.
    if (isBusy()) throw new BusyError();
    if (!user || !consumeEmailCode(email, 'reset', otp)) {
      res.status(400).send({ error: 'Invalid or expired OTP' });
      return;
    }

    if (!(await User.changePassword(user.id, password, { email }))) {
      res.status(400).send({ error: 'Invalid or expired OTP' });
      return;
    }

    res.send({ message: 'Password changed successfully' });
  } catch (error) {
    if (error instanceof BusyError) throw error;
    log.error('Password not reset', { error });
    res.status(500).send({ error: 'Unable to reset password. Please try again.' });
  }
});

router.put('/', passwordChangeLimiter, async (req, res) => {
  try {
    const loggedInUser = await getWebLoggedInUser(req);
    if (!loggedInUser) {
      res.status(401).send({ error: 'Not logged in' });
      return;
    }

    const { oldPassword, password } = req.body;
    if (!oldPassword || !password) {
      res.status(400).send({ error: 'Missing password' });
      return;
    }

    if (!isValidPassword(password)) {
      res.status(400).send({ error: 'Invalid password' });
      return;
    }

    const [{ password: userPassword }] = await User.get([User.PASSWORD], [User.ID, loggedInUser.id]);
    if (!(await comparePassword(oldPassword, userPassword))) {
      res.status(400).send({ error: 'Incorrect password' });
      return;
    }

    if (!(await User.changePassword(loggedInUser.id, password, { token: getToken(req), password: userPassword }))) {
      res.status(409).send({ error: 'Your account was changed at the same time. Please try again.' });
      return;
    }

    res.send({ message: 'Password changed successfully' });
  } catch (error) {
    if (error instanceof BusyError) throw error;
    log.error('Password not changed', { error });
    res.status(500).send({ error: 'Unable to change password. Please try again.' });
  }
});

module.exports = router;
