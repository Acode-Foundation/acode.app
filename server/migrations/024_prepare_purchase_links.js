module.exports = {
  version: 24,
  name: 'prepare_purchase_links',
  up(db) {
    // Purchases can be linked to an account now, so the queries for the plugins of an account have to find old ones too. The
    // column is text in older databases, where they compare with '0.0', but orders until January 2026 have '0'.
    db.exec("UPDATE purchase_order SET state = '0.0' WHERE typeof(state) = 'text' AND state = '0'");
    // Accounts that are deleted from now on release their purchases themselves, see `releasePlugins` in entities/user.js.
    db.exec(`UPDATE purchase_order SET user_id = NULL
      WHERE COALESCE(provider, 'google_play') = 'google_play' AND user_id IN (SELECT id FROM user WHERE role = 'deleted')`);
  },
};
