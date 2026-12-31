const { Router } = require('express');
const { BusyError, comparePassword, isOutdated } = require('../password');
const login = require('../entities/login');
const user = require('../entities/user');
const { getLoggedInUser, getToken } = require('../lib/helpers');
const { loginLimiter } = require('../lib/rateLimits');
const { rejectSignedIn } = require('../lib/guestOnly');
const log = require('../lib/log')('auth');

const route = Router();

route.get('/', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const loggedInUser = await getLoggedInUser(req);

    if (!loggedInUser) {
      res.status(401).send({ error: 'Not logged in.' });
      return;
    }

    res.send(loggedInUser);
  } catch (error) {
    res.status(500).send(error.message);
  }
});

route.post('/', loginLimiter, rejectSignedIn, async (req, res) => {
  const { email, password } = req.body;

  if (typeof email !== 'string' || !email || !password) {
    res.status(400).send({ error: 'Email and password are required.' });
    return;
  }

  try {
    const token = await signIn(email, password);
    if (!token) {
      res.status(400).send({ error: 'Email or Password is incorrect.' });
      return;
    }

    // set the token in the cookie
    res.cookie('token', token, {
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 1000 * 60 * 60 * 24 * 30,
    });

    res.send({ message: 'Logged in', token });
  } catch (error) {
    if (error instanceof BusyError) throw error;
    log.error('Sign-in failed', { error });
    res.status(500).send({ error: 'Unable to sign in. Please try again.' });
  }
});

route.delete('/', async (req, res) => {
  const token = getToken(req);

  if (!token) {
    res.status(400).send({ error: 'Not logged in.' });
    return;
  }

  try {
    await login.delete([login.TOKEN, token]);
    res.clearCookie('token');
    res.send({ message: 'Logged out' });
  } catch (error) {
    res.status(500).send(error.message);
  }
});

/**
 * @param {string} email
 * @param {string} password
 * @returns {Promise<string | null>} the token of the new login
 */
async function signIn(email, password) {
  // Twice, because another sign-in can save an old password in the new way between the check and the login.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [account] = await user.get([user.ID, user.PASSWORD], [user.EMAIL, email]);
    // Also without an account, because it takes a while.
    const isRight = await comparePassword(password, account?.password);
    if (!account || !isRight) return null;

    const token = login.addWebLogin(account.id, account.password);
    if (!token) continue;
    if (isOutdated(account.password)) {
      await user.renewPasswordHash(account.id, password, account.password).catch((error) => {
        // The next sign-in tries again.
        if (!(error instanceof BusyError)) log.error('Password not saved again', { error });
      });
    }
    return token;
  }
  return null;
}

module.exports = route;
