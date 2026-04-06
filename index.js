require('dotenv').config();

const { Client, GatewayIntentBits, Partials, Events } = require('discord.js');
const crypto  = require('crypto');
const express = require('express');
const db      = require('./db');

// ── Validate required env vars ──────────────────────────────────────────────
const { BOT_TOKEN, DATABASE_URL, OWNER_ID } = process.env;
if (!BOT_TOKEN || !DATABASE_URL || !OWNER_ID) {
  console.error('Missing required environment variables: BOT_TOKEN, DATABASE_URL, OWNER_ID');
  process.exit(1);
}

// ── Discord client ───────────────────────────────────────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel, Partials.Message],
});

// ── Helpers ──────────────────────────────────────────────────────────────────────────

/** Generates a key in the format ZH-XXXX-XXXX-XXXX (random hex, uppercase). */
function generateKey() {
  const seg = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `ZH-${seg()}-${seg()}-${seg()}`;
}

/**
 * Returns the user's active key, or creates a brand-new one.
 * @param {string} userId
 * @returns {{ key: string, expiresAt: Date, isNew: boolean }}
 */
async function getOrCreateKey(userId) {
  const existing = await db.getActiveKey(userId);
  if (existing) {
    return { key: existing.key_string, expiresAt: new Date(existing.expires_at), isNew: false };
  }

  // Collision guard (practically impossible but good practice)
  let keyString = null;
  for (let i = 0; i < 10; i++) {
    const candidate = generateKey();
    if (!(await db.isKeyTaken(candidate))) {
      keyString = candidate;
      break;
    }
  }
  if (!keyString) throw new Error('Failed to generate a unique key after 10 attempts');

  const expiresAt = await db.createKey(keyString, userId);
  return { key: keyString, expiresAt, isNew: true };
}

/** Formats an expiry Date as a Discord timestamp tag. */
function expireTag(date) {
  return `<t:${Math.floor(new Date(date).getTime() / 1000)}:R>`;
}

// ── Ready ────────────────────────────────────────────────────────────────────────────
client.once(Events.ClientReady, async () => {
  await db.init();
  console.log(`[ZH Bot] Logged in as ${client.user.tag}`);

  // Clean up expired keys every hour
  setInterval(async () => {
    try {
      const n = await db.cleanExpired();
      if (n > 0) console.log(`[ZH Bot] Cleaned ${n} expired key(s)`);
    } catch (err) {
      console.error('[ZH Bot] Cleanup error:', err);
    }
  }, 60 * 60 * 1000);
});

// ── Message handler ───────────────────────────────────────────────────────────────────
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;

  const raw = message.content.trim();
  const lower = raw.toLowerCase();
  const isOwner = message.author.id === OWNER_ID;

  // ── !key — get or return active key (all users) ────────────────────────────────────
  if (lower === '!key') {
    try {
      const { key, expiresAt, isNew } = await getOrCreateKey(message.author.id);
      const msg = isNew
        ? `🔑 Here is your **ZeroHuman** key:\n\`\`\`\n${key}\n\`\`\`Expires ${expireTag(expiresAt)}`
        : `🔑 You already have an active key:\n\`\`\`\n${key}\n\`\`\`Expires ${expireTag(expiresAt)}`;
      await message.reply(msg);
    } catch (err) {
      console.error('[ZH Bot] !key error:', err);
      await message.reply('❌ Something went wrong. Please try again later.');
    }
    return;
  }

  // ── Admin commands (OWNER_ID only) ──────────────────────────────────────────────────
  if (!isOwner) return;

  const parts = raw.split(/\s+/);
  if (parts[0].toLowerCase() !== '!admin') return;

  const sub = parts[1]?.toLowerCase();

  // !! !admin generate @user
  if (sub === 'generate') {
    const target = message.mentions.users.first();
    if (!target) return message.reply('Usage: `!admin generate @user`');

    try {
      await db.revokeByUser(target.id); // clear any existing key first

      let keyString = null;
      for (let i = 0; i < 10; i++) {
        const candidate = generateKey();
        if (!(await db.isKeyTaken(candidate))) { keyString = candidate; break; }
      }
      if (!keyString) throw new Error('Could not generate unique key');

      const expiresAt = await db.createKey(keyString, target.id);
      await message.reply(
        `✅ Key generated for **${target.tag}**:\n\`\`\`\n${keyString}\n\`\`\`Expires ${expireTag(expiresAt)}`
      );
    } catch (err) {
      console.error('[ZH Bot] !admin generate error:', err);
      await message.reply('❌ Error generating key.');
    }

  // !! !admin revoke @user  OR  !admin revoke ZH-XXXX-XXXX-XXXX
  } else if (sub === 'revoke') {
    const target = message.mentions.users.first();
    const keyArg = target ? null : parts[2]?.toUpperCase();

    if (!target && !keyArg) {
      return message.reply('Usage: `!admin revoke @user` or `!admin revoke <key>`');
    }

    try {
      const revoked = target
        ? await db.revokeByUser(target.id)
        : await db.revokeByKey(keyArg);

      if (revoked) {
        await message.reply(`✅ Revoked key: \`${revoked}\``);
      } else {
        await message.reply('❌ No active key found for that target.');
      }
    } catch (err) {
      console.error('[ZH Bot] !admin revoke error:', err);
      await message.reply('❌ Error revoking key.');
    }

  // !! !admin stats
  } else if (sub === 'stats') {
    try {
      const s = await db.getStats();
      await message.reply(
        `📊 **Key Statistics**\n` +
        `Active:  **${s.active}**\n` +
        `Expired: **${s.expired}** (pending cleanup)\n` +
        `Total in DB: **${s.total}**`
      );
    } catch (err) {
      console.error('[ZH Bot] !admin stats error:', err);
      await message.reply('❌ Error fetching stats.');
    }

  // !! !admin list [active|all]
  } else if (sub === 'list') {
    const activeOnly = parts[2]?.toLowerCase() !== 'all';

    try {
      const rows = await db.listKeys(activeOnly, 20);
      if (rows.length === 0) return message.reply('No keys found.');

      const lines = rows.map(r =>
        `\`${r.key_string}\` — <@${r.discord_user_id}> — expires ${expireTag(r.expires_at)}`
      );
      const header = `📋 **Keys (${activeOnly ? 'active' : 'all'} — up to 20):**\n`;
      const body = header + lines.join('\n');

      // Stay within Discord's 2 000-character message limit
      await message.reply(body.length <= 2000 ? body : body.slice(0, 1997) + '…');
    } catch (err) {
      console.error('[ZH Bot] !admin list error:', err);
      await message.reply('❌ Error listing keys.');
    }

  // !! !admin (unknown sub-command → show help)
  } else {
    await message.reply(
      '**Admin Commands**\n' +
      '`!admin generate @user` — Force-generate a key for a user\n' +
      '`!admin revoke @user` — Revoke a user\'s key\n' +
      '`!admin revoke <key>` — Revoke a specific key\n' +
      '`!admin stats` — View key statistics\n' +
      '`!admin list [active|all]` — List keys (default: active only)'
    );
  }
});
// ── HTTP API (used by zerohuman.lua to validate keys) ───────────────────────
const app = express();

app.get('/validate', async (req, res) => {
  // Shared secret — set API_SECRET in Railway env vars
  const secret = req.headers['x-api-secret'];
  if (!process.env.API_SECRET || secret !== process.env.API_SECRET) {
    return res.status(401).json({ valid: false, error: 'Unauthorized' });
  }

  const key = (req.query.key || '').trim().toUpperCase();
  if (!key) return res.status(400).json({ valid: false, error: 'Missing key' });

  try {
    const isValid = await db.validateKey(key);
    return res.json({ valid: isValid });
  } catch (err) {
    console.error('[ZH API] validate error:', err);
    return res.status(500).json({ valid: false, error: 'Internal error' });
  }
});

// Health-check endpoint (Railway uses this to confirm the service is up)
app.get('/health', (_req, res) => res.json({ status: 'ok' }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`[ZH API] Listening on port ${PORT}`));
// ── Start ────────────────────────────────────────────────────────────────────────────
client.login(BOT_TOKEN).catch(err => {
  console.error('[ZH Bot] Login failed:', err);
  process.exit(1);
});
