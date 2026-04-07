require('dotenv').config();

const { Client, GatewayIntentBits, Events, REST, Routes, SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const crypto  = require('crypto');
const express = require('express');
const db      = require('./db');

// ── Validate required env vars ──────────────────────────────────────────────
const { BOT_TOKEN, DATABASE_URL, OWNER_ID } = process.env;
if (!BOT_TOKEN || !DATABASE_URL || !OWNER_ID) {
  console.error('Missing required environment variables: BOT_TOKEN, DATABASE_URL, OWNER_ID');
  process.exit(1);
}

// ── Slash command definitions ────────────────────────────────────────────────
const commands = [
  new SlashCommandBuilder()
    .setName('key')
    .setDescription('Get your ZeroHuman access key'),

  new SlashCommandBuilder()
    .setName('admin')
    .setDescription('Admin key management (owner only)')
    .addSubcommand(sub =>
      sub.setName('generate')
        .setDescription('Generate a key for a user')
        .addUserOption(opt => opt.setName('user').setDescription('Target user').setRequired(true))
    )
    .addSubcommand(sub =>
      sub.setName('revoke')
        .setDescription('Revoke a key by user or key string')
        .addUserOption(opt => opt.setName('user').setDescription('Target user'))
        .addStringOption(opt => opt.setName('key').setDescription('Key string (e.g. ZH-XXXX-XXXX-XXXX)'))
    )
    .addSubcommand(sub =>
      sub.setName('stats')
        .setDescription('View key statistics')
    )
    .addSubcommand(sub =>
      sub.setName('list')
        .setDescription('List keys')
        .addStringOption(opt =>
          opt.setName('filter')
            .setDescription('Which keys to show')
            .addChoices(
              { name: 'Active only', value: 'active' },
              { name: 'All', value: 'all' },
            )
        )
    ),
].map(c => c.toJSON());

// ── Discord client ───────────────────────────────────────────────────────────────────
const client = new Client({
  intents: [GatewayIntentBits.Guilds],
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

  // Register slash commands globally
  const rest = new REST().setToken(BOT_TOKEN);
  await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
  console.log('[ZH Bot] Slash commands registered');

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

// ── Interaction handler ───────────────────────────────────────────────────────────────
client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  const { commandName } = interaction;

  // ── /key — get or return active key (all users, ephemeral) ───────────────────────
  if (commandName === 'key') {
    await interaction.deferReply({ ephemeral: true });
    try {
      const { key, expiresAt, isNew } = await getOrCreateKey(interaction.user.id);
      const embed = new EmbedBuilder()
        .setColor(0x1a1a1a)
        .setTitle('🔑 Your ZeroHuman Key')
        .setDescription(`\`\`\`\n${key}\n\`\`\``)
        .addFields({ name: 'Status', value: isNew ? '✨ New key generated' : '♻️ Existing key', inline: true })
        .addFields({ name: 'Expires', value: expireTag(expiresAt), inline: true })
        .setFooter({ text: 'ZeroHuman • Keep your key private' })
        .setTimestamp();
      await interaction.editReply({ embeds: [embed] });
    } catch (err) {
      console.error('[ZH Bot] /key error:', err);
      const embed = new EmbedBuilder().setColor(0xff0000).setDescription('❌ Something went wrong. Please try again later.');
      await interaction.editReply({ embeds: [embed] });
    }
    return;
  }

  // ── /admin — owner only, all replies ephemeral ───────────────────────────────────
  if (commandName === 'admin') {
    if (interaction.user.id !== OWNER_ID) {
      const embed = new EmbedBuilder().setColor(0xff0000).setDescription('❌ You are not authorized to use admin commands.');
      return interaction.reply({ embeds: [embed], ephemeral: true });
    }

    await interaction.deferReply({ ephemeral: true });
    const sub = interaction.options.getSubcommand();

    try {
      // /admin generate @user
      if (sub === 'generate') {
        const target = interaction.options.getUser('user');
        await db.revokeByUser(target.id);

        let keyString = null;
        for (let i = 0; i < 10; i++) {
          const candidate = generateKey();
          if (!(await db.isKeyTaken(candidate))) { keyString = candidate; break; }
        }
        if (!keyString) throw new Error('Could not generate unique key');

        const expiresAt = await db.createKey(keyString, target.id);
        const embed = new EmbedBuilder()
          .setColor(0x00c853)
          .setTitle('✅ Key Generated')
          .addFields({ name: 'User', value: `<@${target.id}>`, inline: true })
          .addFields({ name: 'Key', value: `\`${keyString}\``, inline: false })
          .addFields({ name: 'Expires', value: expireTag(expiresAt), inline: true })
          .setTimestamp();
        await interaction.editReply({ embeds: [embed] });

      // /admin revoke @user | key:ZH-XXXX
      } else if (sub === 'revoke') {
        const target = interaction.options.getUser('user');
        const keyArg = interaction.options.getString('key')?.toUpperCase();

        if (!target && !keyArg) {
          const errEmbed = new EmbedBuilder().setColor(0xff0000).setDescription('❌ Provide either a user or a key string.');
          return interaction.editReply({ embeds: [errEmbed] });
        }

        const revoked = target
          ? await db.revokeByUser(target.id)
          : await db.revokeByKey(keyArg);

        const embed = revoked
          ? new EmbedBuilder().setColor(0x00c853).setTitle('✅ Key Revoked').setDescription(`\`${revoked}\``).setTimestamp()
          : new EmbedBuilder().setColor(0xff0000).setDescription('❌ No active key found for that target.');
        await interaction.editReply({ embeds: [embed] });

      // /admin stats
      } else if (sub === 'stats') {
        const s = await db.getStats();
        const embed = new EmbedBuilder()
          .setColor(0x1a1a1a)
          .setTitle('📊 Key Statistics')
          .addFields(
            { name: 'Active', value: s.active, inline: true },
            { name: 'Expired', value: s.expired, inline: true },
            { name: 'Total', value: s.total, inline: true },
          )
          .setTimestamp();
        await interaction.editReply({ embeds: [embed] });

      // /admin list [active|all]
      } else if (sub === 'list') {
        const activeOnly = interaction.options.getString('filter') !== 'all';
        const rows = await db.listKeys(activeOnly, 20);
        if (rows.length === 0) {
          const empty = new EmbedBuilder().setColor(0xff9800).setDescription('No keys found.');
          return interaction.editReply({ embeds: [empty] });
        }

        const lines = rows.map(r =>
          `\`${r.key_string}\` — <@${r.discord_user_id}> — expires ${expireTag(r.expires_at)}`
        );
        const desc = lines.join('\n');
        const embed = new EmbedBuilder()
          .setColor(0x1a1a1a)
          .setTitle(`📋 Keys — ${activeOnly ? 'Active' : 'All'} (up to 20)`)
          .setDescription(desc.length <= 4096 ? desc : desc.slice(0, 4093) + '…')
          .setTimestamp();
        await interaction.editReply({ embeds: [embed] });
      }

    } catch (err) {
      console.error(`[ZH Bot] /admin ${sub} error:`, err);
      const embed = new EmbedBuilder().setColor(0xff0000).setDescription('❌ Something went wrong.');
      await interaction.editReply({ embeds: [embed] });
    }
  }
});
// ── HTTP API (used by zerohuman.lua to validate keys) ───────────────────────
const app = express();
const rateLimit = require('express-rate-limit');

// Railway routes through a reverse proxy — required for accurate per-IP rate limiting
app.set('trust proxy', 1);

// Rate limit: 5 attempts per IP per minute on /validate
const validateLimiter = rateLimit({
  windowMs: 60_000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { valid: false, error: 'Rate limited — try again later' },
});

app.post('/validate', validateLimiter, express.json(), async (req, res) => {
  const { key, hwid, userId } = req.body || {};

  if (!key || typeof key !== 'string') {
    return res.status(400).json({ valid: false, error: 'Missing key' });
  }
  if (!hwid || typeof hwid !== 'string' || !userId || typeof userId !== 'string') {
    return res.status(400).json({ valid: false, error: 'Missing identity (hwid/userId)' });
  }

  const keyUpper = key.trim().toUpperCase();

  try {
    const doc = await db.validateAndBind(keyUpper, hwid, String(userId));

    if (!doc) {
      return res.json({ valid: false });
    }

    // Generate a short-lived session token
    const session = crypto.randomUUID();
    await db.createSession(session, keyUpper, hwid, String(userId));

    return res.json({ valid: true, session });
  } catch (err) {
    if (err.message === 'HWID_MISMATCH') {
      return res.status(403).json({ valid: false, error: 'Key is bound to another device' });
    }
    console.error('[ZH API] validate error:', err);
    return res.status(500).json({ valid: false, error: 'Internal error' });
  }
});

// ── Telemetry endpoint (app stability data only, requires valid session) ────
const telemetryLimiter = rateLimit({
  windowMs: 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Rate limited' },
});

app.post('/telemetry', telemetryLimiter, express.json(), async (req, res) => {
  const { session, events } = req.body || {};

  if (!session || typeof session !== 'string') {
    return res.status(400).json({ ok: false, error: 'Missing session' });
  }
  if (!Array.isArray(events) || events.length === 0 || events.length > 50) {
    return res.status(400).json({ ok: false, error: 'Invalid events array (1-50 items)' });
  }

  try {
    const valid = await db.validateSession(session);
    if (!valid) {
      return res.status(401).json({ ok: false, error: 'Invalid session' });
    }

    await db.insertTelemetry(session, events);
    return res.json({ ok: true });
  } catch (err) {
    console.error('[ZH API] telemetry error:', err);
    return res.status(500).json({ ok: false, error: 'Internal error' });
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
