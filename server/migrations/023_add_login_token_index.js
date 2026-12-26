module.exports = {
  version: 23,
  name: 'add_login_token_index',
  up(db) {
    // Every signed-in request looks its session up by token. Not unique, since nothing guaranteed that before.
    db.exec('CREATE INDEX IF NOT EXISTS idx_login_token ON login (token)');
  },
};
