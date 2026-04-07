const { MongoClient } = require('mongodb');

let db, keys, sessions;

async function init() {
  const client = new MongoClient(process.env.DATABASE_URL);
  await client.connect();
  db = client.db();                       // uses the DB name from the connection string
  keys = db.collection('keys');
  sessions = db.collection('sessions');

  // Indexes for fast lookups
  await keys.createIndex({ key_string: 1 }, { unique: true });
  await keys.createIndex({ discord_user_id: 1 });
  await keys.createIndex({ expires_at: 1 });

  // Session indexes
  await sessions.createIndex({ session_id: 1 }, { unique: true });
  await sessions.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 }); // TTL auto-cleanup

  console.log('[ZH DB] Connected to MongoDB');
}

async function getActiveKey(userId) {
  const doc = await keys.findOne({
    discord_user_id: userId,
    expires_at: { $gt: new Date() },
  });
  return doc || null;
}

async function isKeyTaken(keyString) {
  const doc = await keys.findOne({ key_string: keyString });
  return !!doc;
}

async function createKey(keyString, userId) {
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  await keys.insertOne({
    key_string: keyString,
    discord_user_id: userId,
    created_at: new Date(),
    expires_at: expiresAt,
  });
  return expiresAt;
}

async function revokeByUser(userId) {
  const doc = await keys.findOneAndDelete({ discord_user_id: userId });
  return doc?.key_string || null;
}

async function revokeByKey(keyString) {
  const doc = await keys.findOneAndDelete({ key_string: keyString });
  return doc?.key_string || null;
}

async function getStats() {
  const now = new Date();
  const [total, active, expired] = await Promise.all([
    keys.countDocuments(),
    keys.countDocuments({ expires_at: { $gt: now } }),
    keys.countDocuments({ expires_at: { $lte: now } }),
  ]);
  return { total: String(total), active: String(active), expired: String(expired) };
}

async function listKeys(activeOnly = true, limit = 20) {
  const filter = activeOnly ? { expires_at: { $gt: new Date() } } : {};
  return keys.find(filter).sort({ created_at: -1 }).limit(limit).toArray();
}

async function cleanExpired() {
  const { deletedCount } = await keys.deleteMany({ expires_at: { $lt: new Date() } });
  return deletedCount;
}

async function validateKey(keyString) {
  const doc = await keys.findOne({
    key_string: keyString,
    expires_at: { $gt: new Date() },
  });
  return !!doc;
}

/**
 * Validates a key and binds it to a specific HWID + Roblox UserId on first use.
 * Subsequent validations reject mismatched identity.
 * @param {string} keyString - The key to validate (uppercase).
 * @param {string} hwid - Hardware ID from the executor.
 * @param {string} userId - Roblox UserId as a string.
 * @returns {object|null} The key document if valid, null if key not found/expired.
 * @throws {Error} With message 'HWID_MISMATCH' if key is bound to a different device.
 */
async function validateAndBind(keyString, hwid, userId) {
  const doc = await keys.findOne({
    key_string: keyString,
    expires_at: { $gt: new Date() },
  });
  if (!doc) return null;

  // First use — bind to this device/user
  if (!doc.bound_hwid) {
    await keys.updateOne(
      { _id: doc._id },
      { $set: { bound_hwid: hwid, bound_user_id: userId } }
    );
    return doc;
  }

  // Subsequent uses — enforce binding
  if (doc.bound_hwid !== hwid || doc.bound_user_id !== userId) {
    throw new Error('HWID_MISMATCH');
  }

  return doc;
}

/**
 * Creates a short-lived session after successful key validation.
 * @param {string} sessionId - A random UUID.
 * @param {string} keyString
 * @param {string} hwid
 * @param {string} userId
 * @returns {Date} Session expiry time.
 */
async function createSession(sessionId, keyString, hwid, userId) {
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes
  await sessions.insertOne({
    session_id: sessionId,
    key_string: keyString,
    hwid,
    user_id: userId,
    created_at: new Date(),
    expires_at: expiresAt,
  });
  return expiresAt;
}

/**
 * Checks whether a session is still valid.
 * @param {string} sessionId
 * @returns {boolean}
 */
async function validateSession(sessionId) {
  const doc = await sessions.findOne({
    session_id: sessionId,
    expires_at: { $gt: new Date() },
  });
  return !!doc;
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
  validateAndBind,
  createSession,
  validateSession,
};
