const Entity = require('./entity');
const preinstalls = require('../lib/pluginPreinstalls');
const PUBLIC_STATS_COLUMNS = ['id', 'name', 'version', 'downloads', 'votes_up', 'votes_down', 'package_updated_at', 'created_at'];

const table = `CREATE TABLE IF NOT EXISTS plugin (
  id TEXT,
  sku TEXT,
  name TEXT,
  version TEXT,
  keywords TEXT,
  user_id INTEGER,
  changelogs TEXT,
  repository text,
  description TEXT,
  contributors TEXT,
  price INTEGER DEFAULT 0,
  downloads TEXT DEFAULT '0',
  status INTEGER DEFAULT (0),
  featured INTEGER NOT NULL DEFAULT 0,
  status_change_message text,
  votes_up integer default 0, 
  votes_down integer default 0, 
  status_change_date timestamp, 
  package_updated_at TIMESTAMP,
  license TEXT DEFAULT 'Unknown',
  download_count INTEGER DEFAULT 0,
  min_version_code INTEGER DEFAULT -1,
  supported_editor TEXT DEFAULT 'cm',
  created_at TIMESTAMP DEFAULT (current_timestamp),
  updated_at TIMESTAMP DEFAULT (current_timestamp),
  CONSTRAINT PLUGIN_PK PRIMARY KEY (id),
  CONSTRAINT FK_plugin_user FOREIGN KEY (user_id) REFERENCES "user"(id)
);

create trigger if not exists plugin_updated_at
  after update on plugin
  for each row
  begin
    update plugin set updated_at = current_timestamp where id = old.id;
  end;

create trigger if not exists plugin_package_updated_at
  after update on plugin
  for each row
  when old.version != new.version
  begin
    update plugin set package_updated_at = current_timestamp where id = old.id;
  end`;

class Plugin extends Entity {
  ID = 'id';
  SKU = 'sku';
  NAME = 'name';
  ICON = 'icon';
  PRICE = 'price';
  STATUS = 'status';
  FEATURED = 'featured';
  STATUS_TEXT = 'status_text';
  AUTHOR = 'author';
  VERSION = 'version';
  USER_ID = 'user_id';
  LICENSE = 'license';
  KEYWORDS = 'keywords';
  VOTES_UP = 'votes_up';
  DOWNLOADS = 'downloads';
  CREATED_AT = 'created_at';
  CHANGELOGS = 'changelogs';
  UPDATED_AT = 'updated_at';
  VOTES_DOWN = 'votes_down';
  REPOSITORY = 'repository';
  DESCRIPTION = 'description';
  AUTHOR_EMAIL = 'author_email';
  CONTRIBUTORS = 'contributors';
  COMMENT_COUNT = 'comment_count';
  AUTHOR_GITHUB = 'author_github';
  AUTHOR_WEBSITE = 'author_website';
  DOWNLOAD_COUNT = 'download_count';
  AUTHOR_VERIFIED = 'author_verified';
  SUPPORTED_EDITOR = 'supported_editor';
  MIN_VERSION_CODE = 'min_version_code';
  STATUS_CHANGE_DATE = 'status_change_date';
  PACKAGE_UPDATED_AT = 'package_updated_at';
  STATUS_CHANGE_MESSAGE = 'status_change_message';

  STATUS_PENDING = 0;
  STATUS_APPROVED = 1;
  STATUS_REJECTED = 2;
  STATUS_DELETED = 3;

  EDITOR_ACE = 'ace';
  EDITOR_CM = 'cm';
  EDITOR_ALL = 'all';

  constructor() {
    super(table);

    this.generateGetSql = this.generateGetSql.bind(this);
    this.getUsersWithPlugin = this.getUsersWithPlugin.bind(this);
  }

  /**
   * Generate the SQL for a get request
   * @param {string[]} columns
   * @param {import('./entity').WhereCondition} where
   * @param {any[]} values
   * @param {import('./entity').Pagination} options
   * @returns {string}
   */
  generateGetSql(
    columns,
    where,
    values,
    {
      page = Entity.default_page,
      limit = Entity.default_limit,
      orderBy = Entity.default_order_by,
      operator = Entity.default_operator,
      orderValues = [],
    },
  ) {
    let sql = `SELECT ${this.#initialColumns.join(',')} FROM ${this.table}`;

    if (Entity.isValidWhere(where)) {
      sql += ` WHERE ${Entity.formatWhere(where, operator, values)}`;
    }

    sql = `SELECT ${columns.join(',')} FROM (
      SELECT ${this.#pluginColumns.join(',')}
      FROM (${sql}) as p
      LEFT JOIN user as u ON p.user_id = u.id
      LEFT JOIN (
        SELECT c.plugin_id, COUNT(c.id) as comment_count 
        FROM comment as c 
        -- Match JavaScript String.trim(), including tabs, newlines and Unicode whitespace.
        WHERE TRIM(c.comment, char(9, 10, 11, 12, 13, 32, 160, 5760,
          8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202,
          8232, 8233, 8239, 8287, 12288, 65279)) <> ''
        GROUP BY c.plugin_id
      ) as c ON p.id = c.plugin_id
    ) AS listing`;

    if (this.mode === 'api') {
      sql += ` ORDER BY ${Array.isArray(orderBy) ? orderBy.join(',') : orderBy} LIMIT ? OFFSET ?`;
      values.push(...orderValues);
      values.push(limit);
      values.push((page - 1) * limit);
    }

    return sql;
  }

  /**
   * Deletes rows from the table based on the where clause
   * @param {Array<[string, any, 'IN'|'=']>} where [column, value, operator?]
   * @param {'AND' | 'OR'} operator when there are multiple where clauses
   */
  delete(where, operator = 'AND') {
    return this.update([this.STATUS, this.STATUS_DELETED], where, operator);
  }

  async deletePermanently(where, operator = 'AND') {
    const [row] = await this.get(this.allColumns, where, operator);
    if (!row) {
      throw new Error('Plugin not found');
    }

    await Entity.execSql('DELETE FROM comment WHERE plugin_id = ?', [row.id], this);
    await Entity.execSql('DELETE FROM download WHERE plugin_id = ?', [row.id], this);
    await Entity.execSql('DELETE FROM purchase_order WHERE plugin_id = ?', [row.id], this);

    return super.delete(where, operator);
  }

  /**
   * Developers the monthly earnings run calculates and pays: current owners, owners who transferred a plugin
   * away since `since` (they earned until it moved), and anyone with earnings not paid yet, who may own no
   * plugin any more.
   * @param {string} [since] 'YYYY-MM-DD', the first day of the month being run; the start of last month if left out
   */
  getUsersWithPlugin(since = null) {
    // Their constructors create the tables this query reads.
    require('./pluginTransfer');
    require('./userEarnings');
    const sql = `select 
    u.*, 
    p.id as payment_method_id, 
    p.paypal_email, 
    p.bank_account_holder, 
    p.bank_account_number,
    p.bank_account_type,
    p.bank_ifsc_code,
    p.bank_swift_code
    from (
      select * from user where id in (
        select user_id from ${this.table}
        union select from_user_id from plugin_transfer where created_at >= coalesce(?, date('now', 'start of month', '-1 month'))
        union select user_id from user_earnings where payment_id is null and amount > 0
      )
    ) u
    left join payment_method p on u.id = p.user_id and p.is_default = true and p.is_deleted = 0`;

    return Entity.execSql(sql, [since], this);
  }

  // Badge requests need only the public counters, without author/comment joins.
  async getPublicStats(id) {
    const row = await Entity.execSqlGet(
      `SELECT ${PUBLIC_STATS_COLUMNS.join(', ')}
       FROM plugin WHERE id = ? AND status = ?`,
      [id, this.STATUS_APPROVED],
      this,
    );
    return preinstalls.publicTotals([row])[0];
  }

  // Share cards need the author's display name, but no comment aggregation or private fields.
  async getPublicOgData(id) {
    const row = await Entity.execSqlGet(
      `SELECT ${PUBLIC_STATS_COLUMNS.map((column) => `p.${column}`).join(', ')}, u.name AS author
       FROM plugin AS p LEFT JOIN user AS u ON p.user_id = u.id
       WHERE p.id = ? AND p.status = ?`,
      [id, this.STATUS_APPROVED],
      this,
    );
    return preinstalls.publicTotals([row])[0];
  }

  get minColumns() {
    return [
      this.ID,
      this.SKU,
      this.ICON,
      this.NAME,
      this.PRICE,
      this.AUTHOR,
      this.USER_ID,
      this.VERSION,
      this.KEYWORDS,
      this.LICENSE,
      this.VOTES_UP,
      this.DOWNLOADS,
      this.REPOSITORY,
      this.VOTES_DOWN,
      this.UPDATED_AT,
      this.CREATED_AT,
      this.COMMENT_COUNT,
      this.SUPPORTED_EDITOR,
      this.AUTHOR_VERIFIED,
      this.MIN_VERSION_CODE,
      this.PACKAGE_UPDATED_AT,
    ];
  }

  get allColumns() {
    return [...this.minColumns, this.STATUS, this.STATUS_TEXT];
  }

  get #initialColumns() {
    return [
      this.ID,
      this.SKU,
      this.NAME,
      `IFNULL(${this.PRICE}, 0) as price`,
      this.VERSION,
      this.DESCRIPTION,
      this.LICENSE,
      this.CONTRIBUTORS,
      this.CHANGELOGS,
      this.KEYWORDS,
      this.USER_ID,
      this.CREATED_AT,
      this.UPDATED_AT,
      this.VOTES_DOWN,
      this.VOTES_UP,
      this.DOWNLOADS,
      this.REPOSITORY,
      this.SUPPORTED_EDITOR,
      this.MIN_VERSION_CODE,
      this.STATUS_CHANGE_DATE,
      this.PACKAGE_UPDATED_AT,
      this.STATUS_CHANGE_MESSAGE,
      this.STATUS,
      this.FEATURED,
      "CASE WHEN status = 0 THEN 'pending' WHEN status = 1 THEN 'approved' WHEN status = 2 THEN 'rejected' WHEN status = 3 THEN 'deleted' END as status_text",
      `'${process.env.HOST}/plugin-icon/' || id as icon`,
    ];
  }

  get #pluginColumns() {
    return [
      'p.id as id',
      'p.sku as sku',
      'p.name as name',
      'p.price as price',
      'p.version as version',
      'p.user_id as user_id',
      'p.license as license',
      'p.contributors as contributors',
      'p.changelogs as changelogs',
      'p.keywords as keywords',
      'p.created_at as created_at',
      'p.updated_at as updated_at',
      'p.status as status',
      'p.featured as featured',
      'p.status_text as status_text',
      'p.supported_editor as supported_editor',
      'p.min_version_code as min_version_code',
      'p.repository as repository',
      'p.status_change_message as status_change_message',
      'p.status_change_date as status_change_date',
      'p.downloads as downloads',
      'IFNULL(votes_up, 0) as votes_up',
      'IFNULL(votes_down, 0) as votes_down',
      'IFNULL(comment_count, 0) as comment_count',
      'p.icon as icon',
      'p.description as description',
      'p.package_updated_at as package_updated_at',
      ...this.#authorColumns,
    ];
  }

  // eslint-disable-next-line class-methods-use-this
  get #authorColumns() {
    return [
      'u.name as author',
      'u.verified as author_verified',
      "IFNULL(u.github, '') as author_github",
      "IFNULL(u.website, '') as author_website",
      'u.email as author_email',
    ];
  }
}

module.exports = new Plugin();
