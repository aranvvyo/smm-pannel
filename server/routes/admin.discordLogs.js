import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAdmin, logSecurity, clientIp } from '../middleware/auth.js';
import {
  DiscordLogError, readConfig, queueStats, saveBotToken, testBot, disconnectBot,
  saveChannel, checkChannel, sendTestLog, claimActionDb, CHANNEL_KINDS,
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

function rateLimited(res, key) {
  if (claimActionDb(getDb(), key, RATE_MS)) return false;
  res.status(429).json({ error: 'Please wait 30 seconds before running this test again.' });
  return true;
}

r.get('/', (req, res) => {
  try {
    const db = getDb();
    return res.json({ ...readConfig(db), queue: queueStats(db), channel_labels: CHANNEL_KINDS });
  } catch (err) { return fail(res, err); }
});

r.get('/interactions', (req, res) => {
  try { return res.json({ items: recentInteractions(getDb(), 50) }); }
  catch (err) { return fail(res, err); }
});

r.put('/bot/token', (req, res) => {
  try {
    const out = saveBotToken(getDb(), req.body?.token);
    audit(req, 'discord_token_saved');
    return res.json({ ok: true, ...out });
  } catch (err) { return fail(res, err); }
});

r.post('/bot/test', async (req, res) => {
  try {
    if (rateLimited(res, `bot-test:${req.user.id}`)) return;
    const out = await testBot(getDb());
    audit(req, 'discord_bot_test', out.status);
    return res.json({ ...out, ...readConfig(getDb()) });
  } catch (err) { return fail(res, err); }
});

r.delete('/bot', (req, res) => {
  try {
    if (req.body?.confirm !== 'DISCONNECT') {
      return res.status(400).json({ error: 'Type DISCONNECT to confirm.' });
    }
    const db = getDb();
    const out = disconnectBot(db);
    audit(req, 'discord_bot_disconnect', `skipped=${out.skipped}`);
    return res.json({ ok: true, ...readConfig(db) });
  } catch (err) { return fail(res, err); }
});

r.put('/channels/:kind', (req, res) => {
  try {
    const kind = String(req.params.kind);
    const out = saveChannel(getDb(), kind, req.body || {});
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
    audit(req, 'discord_test_log', `${kind}:${out.status}`);
    return res.json({ ...out, ...readConfig(getDb()) });
  } catch (err) { return fail(res, err); }
});

export default r;
