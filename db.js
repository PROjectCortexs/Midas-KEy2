const { MongoClient } = require('mongodb');

let db, keys, sessions, telemetry, system_config;

async function init() {
  const client = new MongoClient(process.env.DATABASE_URL);
  await client.connect();
  db = client.db();                       // uses the DB name from the connection string
  keys = db.collection('keys');
  sessions = db.collection('sessions');
  system_config = db.collection('system_config');

  // Indexes for fast lookups
  await keys.createIndex({ key_string: 1 }, { unique: true });
  await keys.createIndex({ discord_user_id: 1 });
  await keys.createIndex({ expires_at: 1 });

  // Session indexes
  await sessions.createIndex({ session_id: 1 }, { unique: true });
  await sessions.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 }); // TTL auto-cleanup

  // Telemetry collection with 30-day TTL auto-cleanup
  telemetry = db.collection('telemetry');
  await telemetry.createIndex({ created_at: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });
  await telemetry.createIndex({ session_id: 1 });

  // Initialize default system config if not exists
  const maint = await system_config.findOne({ _id: 'maintenance' });
  if (!maint) await system_config.insertOne({ _id: 'maintenance', active: false });

  const statusMsg = await system_config.findOne({ _id: 'status_message' });
  if (!statusMsg) await system_config.insertOne({ _id: 'status_message', channelId: null, messageId: null });

  const overrides = await system_config.findOne({ _id: 'status_overrides' });
  if (!overrides) await system_config.insertOne({ _id: 'status_overrides', "Key System": null, "Discord Bot": null, "Database": null });

  console.log('[MIDAS DB] Connected to MongoDB');
}

// --- System Config Methods ---

async function fetchMaintenance() {
  const doc = await system_config.findOne({ _id: 'maintenance' });
  return doc ? doc.active : false;
}

async function setMaintenance(active) {
  await system_config.updateOne({ _id: 'maintenance' }, { $set: { active } }, { upsert: true });
}

async function getStatusMessage() {
  const doc = await system_config.findOne({ _id: 'status_message' });
  return doc || { channelId: null, messageId: null };
}

async function updateStatusMessage(channelId, messageId) {
  await system_config.updateOne({ _id: 'status_message' }, { $set: { channelId, messageId } }, { upsert: true });
}

async function getStatusOverrides() {
  const doc = await system_config.findOne({ _id: 'status_overrides' });
  return doc || { "Key System": null, "Discord Bot": null, "Database": null };
}

async function setStatusOverride(service, status) {
  const update = {};
  update[service] = status; // either "Online", "Degraded", "Offline", "Maintenance", or null to clear
  await system_config.updateOne({ _id: 'status_overrides' }, { $set: update }, { upsert: true });
}

// ------------------------------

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

/**
 * Inserts telemetry events in bulk. Each event gets the session ID and timestamp.
 * @param {string} sessionId
 * @param {Array} events - Array of { event, data, timestamp }
 */
async function insertTelemetry(sessionId, events) {
  const docs = events.map(e => ({
    session_id: sessionId,
    event: String(e.event || 'unknown').slice(0, 64),
    data: typeof e.data === 'object' && e.data !== null ? e.data : {},
    client_ts: e.timestamp || null,
    created_at: new Date(),
  }));
  await telemetry.insertMany(docs);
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
  insertTelemetry,
  fetchMaintenance,
  setMaintenance,
  getStatusMessage,
  updateStatusMessage,
  getStatusOverrides,
  setStatusOverride,
  getDbInstance: () => db, // Required for explicit ping checking
};
