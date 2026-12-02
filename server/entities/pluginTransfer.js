const Entity = require('./entity');

// Append-only history of plugin ownership transfers. Rows are never updated or
// deleted: a transfer is final, and this is the record of who gave what to whom.
const table = `CREATE TABLE IF NOT EXISTS plugin_transfer (
  id INTEGER PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  plugin_name TEXT,
  from_user_id INTEGER NOT NULL,
  to_user_id INTEGER NOT NULL,
  agreement_version TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT (current_timestamp),
  FOREIGN KEY (from_user_id) REFERENCES user(id),
  FOREIGN KEY (to_user_id) REFERENCES user(id)
);

CREATE INDEX IF NOT EXISTS idx_plugin_transfer_plugin ON plugin_transfer (plugin_id, id);
CREATE INDEX IF NOT EXISTS idx_plugin_transfer_from ON plugin_transfer (from_user_id);
CREATE INDEX IF NOT EXISTS idx_plugin_transfer_to ON plugin_transfer (to_user_id)`;

class PluginTransfer extends Entity {
  ID = 'id';
  PLUGIN_ID = 'plugin_id';
  PLUGIN_NAME = 'plugin_name';
  FROM_USER_ID = 'from_user_id';
  TO_USER_ID = 'to_user_id';
  AGREEMENT_VERSION = 'agreement_version';
  CREATED_AT = 'created_at';

  /** Bump when the agreement text on the transfer page changes. */
  AGREEMENT_VERSION_CURRENT = '2026-12-02';

  constructor() {
    super(table);
  }
}

module.exports = new PluginTransfer();
