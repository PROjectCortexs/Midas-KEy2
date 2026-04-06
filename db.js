const { MongoClient } = require('mongodb');

let db, keys;

async function init() {
  const client = new MongoClient(process.env.DATABASE_URL);
  await client.connect();
  db = client.db();                       // uses the DB name from the connection string
  keys = db.collection('keys');

  // Indexes for fast lookups
  await keys.createIndex({ key_string: 1 }, { unique: true });
  await keys.createIndex({ discord_user_id: 1 });
  await keys.createIndex({ expires_at: 1 });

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
