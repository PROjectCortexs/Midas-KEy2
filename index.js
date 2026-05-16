require('dotenv').config();

const { Client, GatewayIntentBits, Events, REST, Routes, SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');
const crypto  = require('crypto');
const express = require('express');
const db      = require('./db');

let botStopping = false;

// ▬▬▬ Validate required env vars ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬
const { BOT_TOKEN, DATABASE_URL, OWNER_ID } = process.env;
if (!BOT_TOKEN || !DATABASE_URL || !OWNER_ID) {
  console.error('Missing required environment variables: BOT_TOKEN, DATABASE_URL, OWNER_ID');
  process.exit(1);
}

// ▬▬▬ Slash command definitions ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬
const commands = [
  new SlashCommandBuilder()
    .setName('key')
    .setDescription('Get your MIDAS access key'),
  
  new SlashCommandBuilder()
    .setName('keystart')
    .setDescription('Staff only: Exits global key maintenance'),
  
  new SlashCommandBuilder()
    .setName('keystop')
    .setDescription('Staff only: Enters global key maintenance'),
    
  new SlashCommandBuilder()
    .setName('status')
    .setDescription('Status configuration')
    .addSubcommand(sub => sub.setName('init').setDescription('Initialize status channel here'))
    .addSubcommand(sub =>
      sub.setName('set')
        .setDescription('Set status override')
        .addStringOption(opt => opt.setName('service').setDescription('Service').setRequired(true).addChoices({name:'Key System', value:'Key System'},{name:'Discord Bot', value:'Discord Bot'},{name:'Database', value:'Database'}))
        .addStringOption(opt => opt.setName('state').setDescription('State').setRequired(true).addChoices({name:'Online', value:'Online'},{name:'Degraded', value:'Degraded'},{name:'Offline', value:'Offline'},{name:'Maintenance', value:'Maintenance'},{name:'Clear Override', value:'Clear'}))
    ),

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
        .addStringOption(opt => opt.setName('key').setDescription('Key string (e.g. MD-XXXX-XXXX-XXXX)'))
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

// ▬▬▬ Discord client ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬
const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});

// ▬▬▬ Helpers ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬

/** Generates a key in the format MD-XXXX-XXXX-XXXX (random hex, uppercase). */
function generateKey() {
  const seg = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `MD-${seg()}-${seg()}-${seg()}`;
}

async function getOrCreateKey(userId) {
  const existing = await db.getActiveKey(userId);
  if (existing) {
    return { key: existing.key_string, expiresAt: new Date(existing.expires_at), isNew: false };
  }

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

function expireTag(date) {
  return `<t:${Math.floor(new Date(date).getTime() / 1000)}:R>`;
}

// ---- Auto-detection Status Embed Updater ----
async function updateStatusEmbed() {
  try {
    const { channelId, messageId } = await db.getStatusMessage();
    if (!channelId) return; // Not initialized
    
    const overrides = await db.getStatusOverrides();
    const isMaintenance = await db.fetchMaintenance();
    
    // Check DB Ping
    let dbOk = false;
    try {
      const pingRes = await db.getDbInstance().command({ ping: 1 });
      dbOk = (pingRes.ok === 1);
    } catch(e) {}
    
    // Check local HTTP endpoint ping to simulate Railway health
    let apiPing = false;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3000);
      const fetchRes = await fetch('http://localhost:' + (process.env.PORT || 3000) + '/health', { signal: controller.signal });
      clearTimeout(timeoutId);
      if (fetchRes.ok) apiPing = true;
    } catch(e) {}

    // Discord Bot heartbeat (websocket ping)
    const isDiscordOk = client.isReady() && client.ws.ping >= 0;

    const autoStates = {
      "Key System": isMaintenance ? "Maintenance" : ((dbOk && apiPing) ? "Online" : (!dbOk && !apiPing ? "Offline" : "Degraded")),
      "Discord Bot": botStopping ? "Offline" : (isDiscordOk ? "Online" : "Offline"),
      "Database": dbOk ? "Online" : "Offline"
    };
    
    const finalStates = {
      "Key System": overrides["Key System"] || autoStates["Key System"],
      "Discord Bot": overrides["Discord Bot"] || autoStates["Discord Bot"],
      "Database": overrides["Database"] || autoStates["Database"],
    };
    
    const emojis = {
      "Online": "🟢",
      "Degraded": "🟡",
      "Offline": "🔴",
      "Maintenance": "🔧"
    };

    const embed = new EmbedBuilder()
      .setTitle('MIDAS Services Status')
      .setColor(0x1a1a1a)
      .addFields(
        { name: 'Key System', value: `${emojis[finalStates["Key System"]]} ${finalStates["Key System"]}`, inline: false },
        { name: 'Discord Bot', value: `${emojis[finalStates["Discord Bot"]]} ${finalStates["Discord Bot"]}`, inline: false },
        { name: 'Database', value: `${emojis[finalStates["Database"]]} ${finalStates["Database"]}`, inline: false }
      )
      .setDescription(`Last updated: <t:${Math.floor(Date.now() / 1000)}:R>`);
      
    const channel = await client.channels.fetch(channelId).catch(()=>null);
    if (!channel) return;
    
    if (messageId) {
      const msg = await channel.messages.fetch(messageId).catch(()=>null);
      if (msg) {
        await msg.edit({ embeds: [embed] });
        return;
      }
    }
    // If msg missing, make a new one
    const newMsg = await channel.send({ embeds: [embed] });
    await db.updateStatusMessage(channel.id, newMsg.id);
  } catch(e) {
     console.error("Status update error:", e);
  }
}

// ▬▬▬ Ready ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬
client.once(Events.ClientReady, async () => {
  await db.init();
  console.log(`[MIDAS Bot] Logged in as ${client.user.tag}`);

  const rest = new REST().setToken(BOT_TOKEN);
  await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
  console.log('[MIDAS Bot] Slash commands registered');

  setInterval(async () => {
    try {
      const n = await db.cleanExpired();
      if (n > 0) console.log(`[MIDAS Bot] Cleaned ${n} expired key(s)`);
    } catch (err) {
      console.error('[MIDAS Bot] Cleanup error:', err);
    }
  }, 60 * 60 * 1000);
  
  // Status check every 3 minutes
  setInterval(updateStatusEmbed, 3 * 60 * 1000);
  await updateStatusEmbed();
});

// ▬▬▬ Interaction handler ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬
client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  const { commandName } = interaction;

  // ▬▬▬ /key ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬
  if (commandName === 'key') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const { key, expiresAt, isNew } = await getOrCreateKey(interaction.user.id);
      const embed = new EmbedBuilder()
        .setColor(0x1a1a1a)
        .setTitle('🗝 Your MIDAS Key')
        .setDescription(`\`\`\`\n${key}\n\`\`\``)
        .addFields({ name: 'Status', value: isNew ? '✨ New key generated' : '♻️ Existing key', inline: true })
        .addFields({ name: 'Expires', value: expireTag(expiresAt), inline: true })
        .setFooter({ text: 'MIDAS • Keep your key private' })
        .setTimestamp();
      await interaction.editReply({ embeds: [embed] });
    } catch (err) {
      console.error('[MIDAS Bot] /key error:', err);
      const embed = new EmbedBuilder().setColor(0xff0000).setDescription("❌ Something went wrong. Please try again later.");
      await interaction.editReply({ embeds: [embed] });
    }
    return;
  }
  
  if (commandName === 'keystart' || commandName === 'keystop' || commandName === 'status') {
    if (interaction.user.id !== OWNER_ID) {
      return interaction.reply({ embeds: [new EmbedBuilder().setColor(0xff0000).setDescription('❌ Unauthorized.')], flags: MessageFlags.Ephemeral });
    }
    
    if (commandName === 'keystart') {
       await interaction.deferReply({ flags: MessageFlags.Ephemeral });
       await db.setMaintenance(false);
       await updateStatusEmbed();
       await interaction.editReply('✅ Key system maintenance reverted. Keys are working again.');
    } 
    else if (commandName === 'keystop') {
       await interaction.deferReply({ flags: MessageFlags.Ephemeral });
       await db.setMaintenance(true);
       await updateStatusEmbed();
       await interaction.editReply('🔧 Key system placed in Maintenance Mode! Keys will return INVALID to shells.');
    }
    else if (commandName === 'status') {
       const sub = interaction.options.getSubcommand();
       if (sub === 'init') {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const mMsg = await interaction.channel.send("Initializing Status...");
          await db.updateStatusMessage(interaction.channel.id, mMsg.id);
          await updateStatusEmbed();
          await interaction.editReply('✅ Channel mapped for status embeds.');
       } else if (sub === 'set') {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const s = interaction.options.getString('service');
          const st = interaction.options.getString('state');
          await db.setStatusOverride(s, st === 'Clear Override' ? null : st);
          await updateStatusEmbed();
          await interaction.editReply(`✅ Override set for ${s}.`);
       }
    }
    return;
  }

  // ▬▬▬ /admin ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬
  if (commandName === 'admin') {
    if (interaction.user.id !== OWNER_ID) {
      const embed = new EmbedBuilder().setColor(0xff0000).setDescription('❌ You are not authorized to use admin commands.');
      return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const sub = interaction.options.getSubcommand();

    try {
      if (sub === "generate") {
        const target = interaction.options.getUser('user');
        await db.revokeByUser(target.id);
        let keyString = generateKey();
        for (let i = 0; i < 10; i++) {
          const candidate = generateKey();
          if (!(await db.isKeyTaken(candidate))) { keyString = candidate; break; }
        }
        const expiresAt = await db.createKey(keyString, target.id);
        const embed = new EmbedBuilder()
          .setColor(0x00c853)
          .setTitle('✅ Key Generated')
          .addFields({ name: 'User', value: `<@${target.id}>`, inline: true })
          .addFields({ name: 'Key', value: `\`\`\`${keyString}\`\`\``, inline: false })
          .addFields({ name: 'Expires', value: expireTag(expiresAt), inline: true })
          .setTimestamp();
        await interaction.editReply({ embeds: [embed] });

      } else if (sub === 'revoke') {
        const target = interaction.options.getUser('user');
        const keyArg = interaction.options.getString('key')?.toUpperCase();
        if (!target && !keyArg) {
          return interaction.editReply({ embeds: [new EmbedBuilder().setColor(0xff0000).setDescription('❌ Provide either a user or a key string.')] });
        }
        const revoked = target ? await db.revokeByUser(target.id) : await db.revokeByKey(keyArg);
        const embed = revoked
          ? new EmbedBuilder().setColor(0x00c853).setTitle("✅ Key Revoked").setDescription(`\`\`\`${revoked}\`\`\``).setTimestamp()
          : new EmbedBuilder().setColor(0xff0000).setDescription("❌ No active key found for that target.");
        await interaction.editReply({ embeds: [embed] });

      } else if (sub === 'stats') {
        const s = await db.getStats();
        const embed = new EmbedBuilder()
          .setColor(0x1a1a1a)
          .setTitle('📊 Key Statistics')
          .addFields(
            { name: 'Active', value: String(s.active), inline: true },
            { name: 'Expired', value: String(s.expired), inline: true },
            { name: 'Total', value: String(s.total), inline: true },
          )
          .setTimestamp();
        await interaction.editReply({ embeds: [embed] });

      } else if (sub === 'list') {
        const activeOnly = interaction.options.getString('filter') !== 'all';
        const rows = await db.listKeys(activeOnly, 20);
        if (rows.length === 0) {
          return interaction.editReply({ embeds: [new EmbedBuilder().setColor(0xff9800).setDescription('No keys found.')] });
        }
        const lines = rows.map(r => `\`\`\`${r.key_string}\`\`\` — <@${r.discord_user_id}> — expires ${expireTag(r.expires_at)}`);
        const desc = lines.join('\n');
        const embed = new EmbedBuilder()
          .setColor(0x1a1a1a)
          .setTitle(`🗂 Keys — ${activeOnly ? 'Active' : 'All'} (up to 20)`)
          .setDescription(desc.length <= 4096 ? desc : desc.slice(0, 4093) + '...')
          .setTimestamp();
        await interaction.editReply({ embeds: [embed] });
      }

    } catch (err) {
      console.error(`[MIDAS Bot] /admin ${sub} error:`, err);
      const embed = new EmbedBuilder().setColor(0xff0000).setDescription('❌ Something went wrong.');
      await interaction.editReply({ embeds: [embed] });
    }
  }
});

// ▬▬▬ HTTP API ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬
const app = express();
const rateLimit = require('express-rate-limit');

app.set('trust proxy', 1);

const validateLimiter = rateLimit({
  windowMs: 60_000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { valid: false, error: 'Rate limited — try again later' },
});

app.post('/validate', validateLimiter, express.json(), async (req, res) => {
  // --- Maintenance Check ---
  const isMaint = await db.fetchMaintenance();
  if (isMaint) {
     return res.status(200).json({ valid: false, error: "MAINTENANCE" }); // Explicit JSON format the script handles
  }
  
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

    const session = crypto.randomUUID();
    await db.createSession(session, keyUpper, hwid, String(userId));

    return res.json({ valid: true, session });
  } catch (err) {
    if (err.message === 'HWID_MISMATCH') {
      return res.status(403).json({ valid: false, error: 'Key is bound to another device' });
    }
    console.error('[MIDAS API] validate error:', err);
    return res.status(500).json({ valid: false, error: 'Internal error' });
  }
});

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
    console.error('[MIDAS API] telemetry error:', err);
    return res.status(500).json({ ok: false, error: 'Internal error' });
  }
});

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => console.log(`[MIDAS API] Listening on port ${PORT}`));

process.on('SIGTERM', async () => {
   botStopping = true;
   await updateStatusEmbed().catch(()=>{});
   process.exit(0);
});

// ▬▬▬ Start ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬
client.login(BOT_TOKEN).catch(err => {
  console.error('[MIDAS Bot] Login failed:', err);
  process.exit(1);
});