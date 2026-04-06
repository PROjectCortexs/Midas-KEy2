require('dotenv').config();

const { Client, GatewayIntentBits, Events, REST, Routes, SlashCommandBuilder } = require('discord.js');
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
      const msg = isNew
        ? `🔑 Here is your **ZeroHuman** key:\n\`\`\`\n${key}\n\`\`\`Expires ${expireTag(expiresAt)}`
        : `🔑 You already have an active key:\n\`\`\`\n${key}\n\`\`\`Expires ${expireTag(expiresAt)}`;
      await interaction.editReply(msg);
    } catch (err) {
      console.error('[ZH Bot] /key error:', err);
      await interaction.editReply('❌ Something went wrong. Please try again later.');
    }
    return;
  }

  // ── /admin — owner only, all replies ephemeral ───────────────────────────────────
  if (commandName === 'admin') {
    if (interaction.user.id !== OWNER_ID) {
      return interaction.reply({ content: '❌ You are not authorized to use admin commands.', ephemeral: true });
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
        await interaction.editReply(
          `✅ Key generated for **${target.tag}**:\n\`\`\`\n${keyString}\n\`\`\`Expires ${expireTag(expiresAt)}`
        );

      // /admin revoke @user | key:ZH-XXXX
      } else if (sub === 'revoke') {
        const target = interaction.options.getUser('user');
        const keyArg = interaction.options.getString('key')?.toUpperCase();

        if (!target && !keyArg) {
          return interaction.editReply('❌ Provide either a user or a key string.');
        }

        const revoked = target
          ? await db.revokeByUser(target.id)
          : await db.revokeByKey(keyArg);

        await interaction.editReply(
          revoked ? `✅ Revoked key: \`${revoked}\`` : '❌ No active key found for that target.'
        );

      // /admin stats
      } else if (sub === 'stats') {
        const s = await db.getStats();
        await interaction.editReply(
          `📊 **Key Statistics**\n` +
          `Active:  **${s.active}**\n` +
          `Expired: **${s.expired}** (pending cleanup)\n` +
          `Total in DB: **${s.total}**`
        );

      // /admin list [active|all]
      } else if (sub === 'list') {
        const activeOnly = interaction.options.getString('filter') !== 'all';
        const rows = await db.listKeys(activeOnly, 20);
        if (rows.length === 0) return interaction.editReply('No keys found.');

        const lines = rows.map(r =>
          `\`${r.key_string}\` — <@${r.discord_user_id}> — expires ${expireTag(r.expires_at)}`
        );
        const header = `📋 **Keys (${activeOnly ? 'active' : 'all'} — up to 20):**\n`;
        const body = header + lines.join('\n');
        await interaction.editReply(body.length <= 2000 ? body : body.slice(0, 1997) + '…');
      }

    } catch (err) {
      console.error(`[ZH Bot] /admin ${sub} error:`, err);
      await interaction.editReply('❌ Something went wrong.');
    }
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
