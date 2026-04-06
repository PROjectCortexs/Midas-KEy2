const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('localhost')
    ? { rejectUnauthorized: false }
    : false,
});

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS keys (
      id            SERIAL PRIMARY KEY,
      key_string    VARCHAR(20) UNIQUE NOT NULL,
      discord_user_id VARCHAR(20) NOT NULL,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at    TIMESTAMPTZ NOT NULL
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_keys_user ON keys (discord_user_id)
  `);
}

async function getActiveKey(userId) {
  const { rows } = await pool.query(
    'SELECT key_string, expires_at FROM keys WHERE discord_user_id = $1 AND expires_at > NOW()',
    [userId]
  );
  return rows[0] || null;
}

async function isKeyTaken(keyString) {
  const { rows } = await pool.query(
    'SELECT 1 FROM keys WHERE key_string = $1',
    [keyString]
  );
  return rows.length > 0;
}

async function createKey(keyString, userId) {
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  await pool.query(
    'INSERT INTO keys (key_string, discord_user_id, expires_at) VALUES ($1, $2, $3)',
    [keyString, userId, expiresAt]
  );
  return expiresAt;
}

async function revokeByUser(userId) {
  const { rows } = await pool.query(
    'DELETE FROM keys WHERE discord_user_id = $1 RETURNING key_string',
    [userId]
  );
  return rows[0]?.key_string || null;
}

async function revokeByKey(keyString) {
  const { rows } = await pool.query(
    'DELETE FROM keys WHERE key_string = $1 RETURNING key_string',
    [keyString]
  );
  return rows[0]?.key_string || null;
}

async function getStats() {
  const { rows } = await pool.query(`
    SELECT
      COUNT(*)                                        AS total,
      COUNT(*) FILTER (WHERE expires_at > NOW())      AS active,
      COUNT(*) FILTER (WHERE expires_at <= NOW())     AS expired
    FROM keys
  `);
  return rows[0];
}

async function listKeys(activeOnly = true, limit = 20) {
  const query = activeOnly
    ? 'SELECT key_string, discord_user_id, expires_at FROM keys WHERE expires_at > NOW() ORDER BY created_at DESC LIMIT $1'
    : 'SELECT key_string, discord_user_id, expires_at FROM keys ORDER BY created_at DESC LIMIT $1';
  const { rows } = await pool.query(query, [limit]);
  return rows;
}

async function cleanExpired() {
  const { rowCount } = await pool.query('DELETE FROM keys WHERE expires_at < NOW()');
  return rowCount;
}

/** Returns true if the key exists and has not expired. */
async function validateKey(keyString) {
  const { rows } = await pool.query(
    'SELECT 1 FROM keys WHERE key_string = $1 AND expires_at > NOW()',
    [keyString]
  );
  return rows.length > 0;
}

module.exports = {
  init,
  getActiveKey,
  isKeyTaken,
  createKey,
  revokeByUser,
  revokeByKey,
  getStats,
  listKeys,
  cleanExpired,
  validateKey,
};
