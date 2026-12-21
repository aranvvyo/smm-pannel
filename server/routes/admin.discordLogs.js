import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAdmin, logSecurity, clientIp } from '../middleware/auth.js';
import {
  DiscordLogError, readConfig, queueStats, saveBotToken, testBot, disconnectBot,
  saveChannel, checkChannel, sendTestLog, claimActionDb, CHANNEL_KINDS,
  setBotEnabled, saveGuild, checkGuild, recordActivity, listDiscordEvents,
  healthSnapshot, retryFailedEvent,
} from '../lib/discordLogs.js';
import { recentInteractions } from '../lib/discordInteractionLog.js';

// Admin-only Discord logging settings. The bot token is write-only: it is accepted
// on PUT /bot/token and never returned. Every response is built by readConfig(),
// which contains no token or ciphertext.
const r = Router();
r.use(requireAdmin);

const RATE_MS = 30 * 1000;

function fail(res, err) {
  if (err instanceof DiscordLogError) return res.status(err.status).json({ error: err.message });
  // Error text here comes from our own code or the database driver. The token is never
  // part of it: Discord errors are built by discordClient.js without the token.
  console.error('[discord-logs] request failed:', String(err?.message || 'unknown').slice(0, 120));
  return res.status(500).json({ error: 'Discord logging request failed. See server logs.' });
}

function audit(req, action, detail) {
  try { logSecurity(req.user.id, req.user.email, action, clientIp(req), detail || null); } catch { /* best effort */ }
}

function activity(req, event, action, status = 'ok', extra = {}) {
  recordActivity(getDb(), {
    event, action, status,
    actor: req.user?.email || null,
    guildId: extra.guildId ?? null,
    channelId: extra.channelId ?? null,
    detail: extra.detail ?? null,
    error: extra.error ?? null,
  });
}

function rateLimited(res, key) {
  if (claimActionDb(getDb(), key, RATE_MS)) return false;
  res.status(429).json({ error: 'Please wait 30 seconds before running this test again.' });
  return true;
}

r.get('/', (req, res) => {
  try {
    const db = getDb();
    return res.json({
      ...readConfig(db),
      queue: queueStats(db),
      health: healthSnapshot(db),
      channel_labels: CHANNEL_KINDS,
    });
  } catch (err) { return fail(res, err); }
});

r.get('/health', (req, res) => {
  try { return res.json(healthSnapshot(getDb())); } catch (err) { return fail(res, err); }
});

r.get('/interactions', (req, res) => {
  try { return res.json({ items: recentInteractions(getDb(), 50) }); }
  catch (err) { return fail(res, err); }
});

// Paginated, filtered log across notifications, button commands and connection events.
r.get('/events', (req, res) => {
  try {
    return res.json(listDiscordEvents(getDb(), {
      type: req.query.type,
      search: req.query.search,
      from: req.query.from,
      to: req.query.to,
      page: req.query.page,
      limit: req.query.limit,
    }));
  } catch (err) { return fail(res, err); }
});

// Manual retry. Only a failed or skipped notification can be retried; a delivered
// event is refused, so a click can never create a duplicate message.
r.post('/events/:id/retry', (req, res) => {
  try {
    const out = retryFailedEvent(getDb(), String(req.params.id));
    activity(req, 'notification_retry', 'Manual retry of a failed notification', 'ok', { detail: `event ${req.params.id}` });
    audit(req, 'discord_event_retry', String(req.params.id));
    return res.json({ ok: true, ...out });
  } catch (err) { return fail(res, err); }
});

r.put('/bot/token', (req, res) => {
  try {
    const out = saveBotToken(getDb(), req.body?.token);
    activity(req, 'bot_token_saved', 'Bot token saved (encrypted)', 'ok', { detail: 'Token replaced or added. Value is never shown.' });
    audit(req, 'discord_token_saved');
    return res.json({ ok: true, ...out });
  } catch (err) { return fail(res, err); }
});

r.put('/bot/enabled', (req, res) => {
  try {
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'Send enabled as true or false.' });
    const out = setBotEnabled(getDb(), enabled);
    activity(req, 'bot_enabled', enabled ? 'Bot notifications turned on' : 'Bot notifications turned off', 'ok');
    audit(req, 'discord_bot_enabled', enabled ? 'on' : 'off');
    return res.json({ ok: true, ...out });
  } catch (err) { return fail(res, err); }
});

r.post('/bot/test', async (req, res) => {
  try {
    if (rateLimited(res, `bot-test:${req.user.id}`)) return;
    const out = await testBot(getDb());
    activity(req, 'bot_test', 'Bot connection test', out.ok ? 'ok' : 'failed', {
      detail: out.ok ? `Connected as ${out.username || 'bot'}` : null,
      error: out.ok ? null : out.error,
    });
    audit(req, 'discord_bot_test', out.status);
    return res.json({ ...out, ...readConfig(getDb()) });
  } catch (err) { return fail(res, err); }
});

// Reconnect: the bot has no persistent socket to reopen, so reconnect re-checks the
// token (and the guild when one is saved) and resumes queued notifications.
r.post('/bot/reconnect', async (req, res) => {
  try {
    if (rateLimited(res, `bot-reconnect:${req.user.id}`)) return;
    const db = getDb();
    const cfg0 = readConfig(db);
    setBotEnabled(db, true);
    const bot = await testBot(db);
    let guild = null;
    if (bot.ok && cfg0.guild.id) guild = await checkGuild(db);
    const out = { ok: bot.ok && (!guild || guild.ok), bot, guild };
    activity(req, 'bot_reconnect', 'Bot reconnect attempt', out.ok ? 'ok' : 'failed', {
      guildId: cfg0.guild.id,
      error: out.ok ? null : (bot.error || guild?.error || null),
    });
    audit(req, 'discord_bot_reconnect', out.ok ? 'ok' : 'failed');
    return res.json({ ...out, ...readConfig(db) });
  } catch (err) { return fail(res, err); }
});

r.delete('/bot', (req, res) => {
  try {
    if (req.body?.confirm !== 'DISCONNECT') {
      return res.status(400).json({ error: 'Type DISCONNECT to confirm.' });
    }
    const db = getDb();
    const out = disconnectBot(db);
    activity(req, 'bot_disconnect', 'Bot disconnected; saved token deleted', 'ok', { detail: `${out.skipped} waiting events skipped` });
    audit(req, 'discord_bot_disconnect', `skipped=${out.skipped}`);
    return res.json({ ok: true, ...readConfig(db) });
  } catch (err) { return fail(res, err); }
});

r.put('/guild', (req, res) => {
  try {
    const out = saveGuild(getDb(), req.body || {});
    activity(req, 'guild_saved', 'Server (Guild) ID saved', 'ok', { guildId: out.guild.id });
    audit(req, 'discord_guild_saved');
    return res.json({ ok: true, ...out });
  } catch (err) { return fail(res, err); }
});

r.post('/guild/check', async (req, res) => {
  try {
    if (rateLimited(res, `guild-check:${req.user.id}`)) return;
    const db = getDb();
    const out = await checkGuild(db);
    activity(req, 'guild_check', 'Server (Guild) connection check', out.ok ? 'ok' : 'failed', {
      guildId: readConfig(db).guild.id,
      detail: out.ok ? `Server: ${out.name || 'connected'}` : null,
      error: out.ok ? null : out.error,
    });
    audit(req, 'discord_guild_check', out.status);
    return res.json({ ...out, ...readConfig(db) });
  } catch (err) { return fail(res, err); }
});

r.put('/channels/:kind', (req, res) => {
  try {
    const kind = String(req.params.kind);
    const out = saveChannel(getDb(), kind, req.body || {});
    activity(req, 'channel_saved', `Channel settings saved (${kind})`, 'ok', {
      channelId: out.channels[kind]?.channel_id || null,
    });
    audit(req, 'discord_channel_saved', kind);
    return res.json({ ok: true, ...out });
  } catch (err) { return fail(res, err); }
});

r.post('/channels/:kind/check', async (req, res) => {
  try {
    const kind = String(req.params.kind);
    if (!Object.hasOwn(CHANNEL_KINDS, kind)) return res.status(400).json({ error: 'Unknown channel.' });
    if (rateLimited(res, `check:${kind}:${req.user.id}`)) return;
    const out = await checkChannel(getDb(), kind);
    activity(req, 'channel_check', `Channel access check (${CHANNEL_KINDS[kind]})`, out.ok ? 'ok' : 'failed', {
      channelId: readConfig(getDb()).channels[kind]?.channel_id || null,
      error: out.ok ? null : out.error,
    });
    audit(req, 'discord_channel_check', `${kind}:${out.status}`);
    return res.json({ ...out, ...readConfig(getDb()) });
  } catch (err) { return fail(res, err); }
});

r.post('/channels/:kind/test', async (req, res) => {
  try {
    const kind = String(req.params.kind);
    if (!Object.hasOwn(CHANNEL_KINDS, kind)) return res.status(400).json({ error: 'Unknown channel.' });
    if (rateLimited(res, `send:${kind}:${req.user.id}`)) return;
    const out = await sendTestLog(getDb(), kind);
    activity(req, 'channel_test', `Test message sent (${CHANNEL_KINDS[kind]})`, out.ok ? 'ok' : 'failed', {
      channelId: readConfig(getDb()).channels[kind]?.channel_id || null,
      error: out.ok ? null : out.error,
    });
    audit(req, 'discord_test_log', `${kind}:${out.status}`);
    return res.json({ ...out, ...readConfig(getDb()) });
  } catch (err) { return fail(res, err); }
});

export default r;
