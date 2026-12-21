// ---------------------------------------------------------------------------
// Discord logging integration.
//
//   Business code writes an event row (discord_outbox) inside or right after
//   the state change it describes. A worker sends the rows to Discord later.
//   A logging failure never throws into order, payment or login code.
//
//   - Bot token: pasted in the admin panel and encrypted at rest with AES-256-GCM
//     (BACKUP_ENCRYPTION_KEY, see secretBox.js). Never returned by any API.
//     An older plain-text value still reads and is encrypted on boot when a key is set.
//   - Each event has a unique idempotency key, so a repeated call writes one row.
//   - Profit uses the ledger (customer debit and refunds) and the supplier's
//     reported charge. Estimated costs are never used.
//   - This module imports no config, database or express code, so it is tested
//     directly against node:sqlite.
// ---------------------------------------------------------------------------
import { randomUUID } from 'node:crypto';
import { readSecret, secretKeyConfigured, encryptSecret } from './secretBox.js';
import { discordJson, DiscordError, validChannelId, validBotToken } from './discordClient.js';

export class DiscordLogError extends Error {
  constructor(status, message) { super(message); this.name = 'DiscordLogError'; this.status = status; }
}

export const CHANNEL_KINDS = Object.freeze({
  order: 'Order Logs',
  auth: 'Login / Logout Logs',
  profit: 'Product Cost & Profit Logs',
  inr: 'INR Payment Confirmations',
});
const KIND_KEYS = Object.keys(CHANNEL_KINDS);
export const CLOSED_STATUSES = Object.freeze(['COMPLETED', 'PARTIAL', 'CANCELED', 'FAILED', 'REFUNDED']);

export const MAX_ATTEMPTS = 8;
const BACKOFF_BASE_MS = 30 * 1000;
const BACKOFF_CAP_MS = 60 * 60 * 1000;
const RETRY_AFTER_CAP_MS = 30 * 1000;
const TEST_INTERVAL_MS = 30 * 1000;
const BRAND_TZ = 'Asia/Kolkata';
export const COLORS = { ok: 0x10b981, info: 0x3b82f6, warn: 0xf59e0b, bad: 0xef4444, muted: 0x64748b };

const K = {
  token: 'discord_logs_token_enc',
  botId: 'discord_logs_bot_id',
  botName: 'discord_logs_bot_username',
  botStatus: 'discord_logs_bot_status',
  botCheckedAt: 'discord_logs_bot_checked_at',
  botError: 'discord_logs_bot_error',
  botLastOk: 'discord_logs_bot_last_ok',
  enabled: 'discord_logs_enabled',
  guildId: 'discord_logs_guild_id',
  guildName: 'discord_logs_guild_name',
  guildStatus: 'discord_logs_guild_status',
  guildCheckedAt: 'discord_logs_guild_checked_at',
  guildError: 'discord_logs_guild_error',
  lastSyncAt: 'discord_logs_last_sync_at',
  dupes: 'discord_logs_dupes_prevented',
  cfgVersion: 'discord_logs_cfg_version',
};
const chKey = (kind, field) => `discord_logs_${kind}_${field}`;

// ---- settings helpers (same table as db.js getSetting/setSetting) -----------
function getS(db, key) {
  const r = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  return r ? r.value : undefined;
}
function setS(db, key, value) {
  db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, String(value));
}
function delS(db, key) { db.prepare('DELETE FROM settings WHERE key=?').run(key); }
const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));

function assertKind(kind) {
  if (!KIND_KEYS.includes(kind)) throw new DiscordLogError(404, 'Unknown log channel.');
}
const toBool = (v) => v === true || v === 'true' || v === 1 || v === '1';

// ---- configuration view (never the token) -----------------------------------
// True when the saved token can be read. Never returns the token.
function tokenDecrypts(db, env) {
  const stored = getS(db, K.token);
  if (!stored) return false;
  try { return Boolean(readSecret(stored, env)); } catch { return false; }
}

export function readConfig(db, env = process.env) {
  const tokenSaved = Boolean(getS(db, K.token));
  const channels = {};
  for (const kind of KIND_KEYS) {
    const id = getS(db, chKey(kind, 'channel_id')) || '';
    channels[kind] = {
      kind,
      label: CHANNEL_KINDS[kind],
      enabled: getS(db, chKey(kind, 'enabled')) === '1',
      channel_id: id,
      channel_valid: validChannelId(id),
      status: getS(db, chKey(kind, 'status')) || 'not_checked',
      checked_at: num(getS(db, chKey(kind, 'checked_at'))),
      error: getS(db, chKey(kind, 'error')) || null,
    };
  }
  const gId = getS(db, K.guildId) || '';
  return {
    key_configured: secretKeyConfigured(env),
    bot: {
      enabled: getS(db, K.enabled) !== '0',
      token_saved: tokenSaved,
      token_usable: tokenSaved && tokenDecrypts(db, env),
      id: getS(db, K.botId) || null,
      username: getS(db, K.botName) || null,
      status: getS(db, K.botStatus) || (tokenSaved ? 'not_tested' : 'not_configured'),
      checked_at: num(getS(db, K.botCheckedAt)),
      last_ok_at: num(getS(db, K.botLastOk)),
      error: getS(db, K.botError) || null,
    },
    guild: {
      id: gId || null,
      valid: !gId || validChannelId(gId),
      name: getS(db, K.guildName) || null,
      status: getS(db, K.guildStatus) || (gId ? 'not_checked' : 'not_set'),
      checked_at: num(getS(db, K.guildCheckedAt)),
      error: getS(db, K.guildError) || null,
    },
    sync: { last_sync_at: num(getS(db, K.lastSyncAt)) },
    channels,
  };
}

export function queueStats(db, now = Date.now()) {
  const c = (sql, ...a) => Number(db.prepare(sql).get(...a).c);
  const day = now - 24 * 60 * 60 * 1000;
  return {
    pending: c("SELECT COUNT(*) c FROM discord_outbox WHERE status='pending'"),
    failed_24h: c("SELECT COUNT(*) c FROM discord_outbox WHERE status='failed' AND updated_at>=?", day),
    delivered_24h: c("SELECT COUNT(*) c FROM discord_outbox WHERE status='delivered' AND delivered_at>=?", day),
  };
}

// ---- bot token --------------------------------------------------------------
export function saveBotToken(db, rawToken, env = process.env) {
  const token = String(rawToken ?? '').trim();
  if (!validBotToken(token)) {
    throw new DiscordLogError(400, 'That does not look like a Discord bot token. Paste the full token from the Developer Portal.');
  }
  if (!secretKeyConfigured(env)) {
    throw new DiscordLogError(503, 'The server has no encryption key, so the token cannot be stored safely. Add BACKUP_ENCRYPTION_KEY (32+ characters) to the server environment, restart, and try again.');
  }
  // Encrypted at rest. The plain token is never written to the database.
  setS(db, K.token, encryptSecret(token, env));
  delS(db, K.botId);
  delS(db, K.botName);
  delS(db, K.botCheckedAt);
  delS(db, K.botError);
  delS(db, K.botLastOk);
  setS(db, K.botStatus, 'not_tested');
  for (const kind of KIND_KEYS) { setS(db, chKey(kind, 'status'), 'not_checked'); delS(db, chKey(kind, 'error')); }
  return readConfig(db, env);
}

// A token saved by an older version in plain text is encrypted in place at boot.
// Idempotent. Without a key the value is left alone (it still works).
export function encryptStoredTokenIfPlain(db, env = process.env) {
  const stored = getS(db, K.token);
  if (!stored || String(stored).startsWith('enc:v1:')) return false;
  if (!secretKeyConfigured(env)) return false;
  setS(db, K.token, encryptSecret(stored, env));
  return true;
}

// Admin switch: when off, notifications wait in the queue and the worker sends nothing.
// The token and channel settings are kept, so turning it back on needs no re-entry.
export function setBotEnabled(db, enabled, now = Date.now()) {
  const on = toBool(enabled);
  setS(db, K.enabled, on ? '1' : '0');
  setS(db, K.cfgVersion, now);
  return readConfig(db);
}

function loadToken(db, env) {
  const stored = getS(db, K.token);
  if (!stored) throw new DiscordLogError(400, 'Save the bot token first.');
  try { return readSecret(stored, env); } catch {
    throw new DiscordLogError(500, 'The saved bot token is in an older encrypted form and cannot be read. Paste the token again.');
  }
}

// Returns the token, or null when none is usable. Used by the worker only.
function usableToken(db, env) {
  const stored = getS(db, K.token);
  if (!stored) return null;
  try { return readSecret(stored, env) || null; } catch { return null; }
}

function mapBotError(err) {
  if (err.status === 401) return 'invalid_token';
  if (!err.status || err.status === 429 || err.status >= 500) return 'unreachable';
  return 'error';
}

export async function testBot(db, env = process.env, opts = {}) {
  const token = loadToken(db, env);
  const now = opts.now ?? Date.now();
  try {
    const me = await discordJson({ method: 'GET', route: '/users/@me', token, apiBase: opts.apiBase, fetchImpl: opts.fetchImpl });
    setS(db, K.botId, String(me.id ?? ''));
    setS(db, K.botName, String(me.username ?? 'bot').slice(0, 80));
    setS(db, K.botStatus, 'connected');
    setS(db, K.botCheckedAt, now);
    setS(db, K.botLastOk, now);
    setS(db, K.lastSyncAt, now);
    delS(db, K.botError);
    return { ok: true, status: 'connected', username: String(me.username ?? '').slice(0, 80) };
  } catch (err) {
    const status = mapBotError(err);
    setS(db, K.botStatus, status);
    setS(db, K.botCheckedAt, now);
    setS(db, K.botError, err.message);
    return { ok: false, status, error: err.message };
  }
}

export function disconnectBot(db, now = Date.now()) {
  delS(db, K.token);
  delS(db, K.botId);
  delS(db, K.botName);
  delS(db, K.botCheckedAt);
  delS(db, K.botError);
  setS(db, K.botStatus, 'disconnected');
  for (const kind of KIND_KEYS) { setS(db, chKey(kind, 'status'), 'bot_missing'); delS(db, chKey(kind, 'error')); }
  const r = db.prepare(
    "UPDATE discord_outbox SET status='skipped', last_error='Bot disconnected before this event was sent.', updated_at=? WHERE status='pending'"
  ).run(now);
  return { skipped: Number(r.changes) };
}

// ---- channels ---------------------------------------------------------------
export function saveChannel(db, kind, input = {}, env = process.env) {
  assertKind(kind);
  // A JSON number cannot carry a 19-digit snowflake exactly; refuse it rather than save a wrong channel.
  if (typeof input.channel_id === 'number') throw new DiscordLogError(400, 'Send the channel ID as text, not a number.');
  const id = input.channel_id !== undefined
    ? String(input.channel_id ?? '').trim()
    : (getS(db, chKey(kind, 'channel_id')) || '');
  const enabled = input.enabled !== undefined ? toBool(input.enabled) : getS(db, chKey(kind, 'enabled')) === '1';
  if (id && !validChannelId(id)) {
    throw new DiscordLogError(400, 'Channel ID must be 17 to 20 digits. Copy it with Developer Mode → Copy Channel ID.');
  }
  if (enabled && !id) throw new DiscordLogError(400, 'Enter a Channel ID before enabling this log.');
  setS(db, chKey(kind, 'channel_id'), id);
  setS(db, chKey(kind, 'enabled'), enabled ? '1' : '0');
  setS(db, chKey(kind, 'status'), 'not_checked');
  delS(db, chKey(kind, 'error'));
  return readConfig(db, env);
}

function channelIdOrThrow(db, kind) {
  const id = getS(db, chKey(kind, 'channel_id')) || '';
  if (!validChannelId(id)) throw new DiscordLogError(400, 'Save a valid Channel ID for this log first.');
  return id;
}

function mapChannelError(err, { send = false } = {}) {
  if (err.status === 401) return 'invalid_token';
  if (err.status === 403) return send ? 'no_send_permission' : 'no_access';
  if (err.status === 404) return 'not_found';
  if (!err.status || err.status === 429 || err.status >= 500) return 'unreachable';
  return 'error';
}

function setChannelResult(db, kind, status, error, now) {
  setS(db, chKey(kind, 'status'), status);
  setS(db, chKey(kind, 'checked_at'), now);
  if (error) setS(db, chKey(kind, 'error'), error); else delS(db, chKey(kind, 'error'));
}

export async function checkChannel(db, kind, env = process.env, opts = {}) {
  assertKind(kind);
  const id = channelIdOrThrow(db, kind);
  const token = loadToken(db, env);
  const now = opts.now ?? Date.now();
  try {
    const ch = await discordJson({ method: 'GET', route: `/channels/${id}`, token, apiBase: opts.apiBase, fetchImpl: opts.fetchImpl });
    const guildId = getS(db, K.guildId) || '';
    if (guildId && ch?.guild_id && String(ch.guild_id) !== String(guildId)) {
      const msg = 'This channel is in a different Discord server than the saved Server (Guild) ID.';
      setChannelResult(db, kind, 'wrong_guild', msg, now);
      return { ok: false, status: 'wrong_guild', error: msg };
    }
    setChannelResult(db, kind, 'ok', null, now);
    return { ok: true, status: 'ok', channel_name: ch?.name ? String(ch.name).slice(0, 100) : null };
  } catch (err) {
    const status = mapChannelError(err);
    setChannelResult(db, kind, status, err.message, now);
    return { ok: false, status, error: err.message };
  }
}

// Rate limiting for admin test actions. Single-process only (documented).
const lastAction = new Map();
export function claimAction(key, minIntervalMs = TEST_INTERVAL_MS, now = Date.now()) {
  const last = lastAction.get(key);
  if (last !== undefined && now - last < minIntervalMs) return false;
  lastAction.set(key, now);
  return true;
}

// Cross-instance rate limit. The timestamp lives in the shared settings table, so a second
// application instance cannot bypass it. Returns true when the action may run now.
export function claimActionDb(db, key, minIntervalMs = TEST_INTERVAL_MS, now = Date.now()) {
  const k = `discord_logs_rl_${String(key)}`.slice(0, 120);
  db.prepare("INSERT INTO settings (key,value) VALUES (?, '0') ON CONFLICT (key) DO NOTHING").run(k);
  const r = db.prepare('UPDATE settings SET value=? WHERE key=? AND CAST(value AS INTEGER) <= ?')
    .run(String(now), k, now - minIntervalMs);
  return Number(r.changes) === 1;
}

export async function sendTestLog(db, kind, env = process.env, opts = {}) {
  assertKind(kind);
  const id = channelIdOrThrow(db, kind);
  const token = loadToken(db, env);
  const now = opts.now ?? Date.now();
  const embed = buildTestEmbed(kind, now);
  try {
    await discordJson({ method: 'POST', route: `/channels/${id}/messages`, token, body: { embeds: [embed] }, apiBase: opts.apiBase, fetchImpl: opts.fetchImpl });
    setChannelResult(db, kind, 'ok', null, now);
    return { ok: true, status: 'ok' };
  } catch (err) {
    const status = mapChannelError(err, { send: true });
    setChannelResult(db, kind, status, err.message, now);
    return { ok: false, status, error: err.message };
  }
}

// ---- formatting ------------------------------------------------------------
export function fmtInr(paise) {
  if (paise === null || paise === undefined || !Number.isFinite(Number(paise))) return 'Not available';
  const n = Number(paise) / 100;
  const neg = n < 0;
  const s = Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${neg ? '-' : ''}₹${s}`;
}
export function fmtTime(ms) {
  if (!Number.isFinite(Number(ms))) return 'Not available';
  return `${new Intl.DateTimeFormat('en-IN', { timeZone: BRAND_TZ, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(Number(ms)))} IST`;
}
const AUTHOR = { name: 'InstaSMM' };
const clip = (s, n = 1000) => String(s ?? '').slice(0, n);
const field = (name, value, inline = false) => ({ name: clip(name, 256), value: clip(value || '—', 1024), inline });

// Masks an email for Discord: a***@d***.com. Input that is not an email is not echoed.
export function maskEmail(email) {
  const s = String(email ?? '').trim();
  const at = s.lastIndexOf('@');
  if (!s) return 'unknown';
  if (at < 1 || at === s.length - 1) return '(not an email address)';
  const local = s.slice(0, at);
  const dom = s.slice(at + 1);
  const dot = dom.lastIndexOf('.');
  const tld = dot > 0 ? dom.slice(dot) : '';
  return `${local[0]}***@${dom[0]}***${tld}`;
}

// ---- embeds (pure; every field is an explicit whitelisted value) ------------
export function buildOrderCreatedEmbed(p) {
  return {
    author: AUTHOR,
    title: '🟢 New order placed',
    description: `**${clip(p.service_name, 120)}** × ${p.quantity} for **${fmtInr(p.charged_inr)}**`,
    color: COLORS.ok,
    fields: [
      field('Order ID', p.order_ref, true),
      field('Customer ID', String(p.user_id), true),
      field('Customer', p.customer_name, true),
      field('Service name', p.service_name, true),
      field('Service ID', p.service_id == null ? 'Not available (service removed)' : String(p.service_id), true),
      field('Provider', p.provider_name, true),
      field('Quantity', String(p.quantity), true),
      field('Customer selling price', fmtInr(p.charged_inr), true),
      field('Initial status', p.status, true),
      field('Created', fmtTime(p.created_at), false),
    ],
    footer: { text: 'InstaSMM · Order logs' },
    timestamp: new Date(Number(p.created_at)).toISOString(),
  };
}

function costText(f) {
  switch (f.cost_status) {
    case 'verified': {
      const usd = f.provider_currency === 'USD' && f.fx_rate
        ? ` (supplier charge ${Number(f.provider_charge).toFixed(4)} USD at ₹${Number(f.fx_rate).toFixed(2)} per USD)`
        : ` (supplier charge ${Number(f.provider_charge).toFixed(4)} ${f.provider_currency || ''})`;
      return `${fmtInr(f.cost_inr)}${usd}`;
    }
    case 'missing': return 'Missing. The supplier did not report a charge. Profit not calculated.';
    case 'demo_unverified': return 'Not an actual cost: demo supplier. Profit not calculated.';
    case 'unsupported_currency': return `Unsupported supplier currency (${f.provider_currency || 'unknown'}). Profit not calculated.`;
    case 'no_ledger': return 'No customer ledger entry found. Profit not calculated.';
    default: return 'Not available';
  }
}

export function buildOrderClosedEmbed(p) {
  const completed = p.status === 'COMPLETED';
  const verified = p.cost_status === 'verified';
  const margin = p.margin_pct == null ? 'Not calculated (no revenue)' : `${Number(p.margin_pct).toFixed(2)}%`;
  let profitText = 'Not calculated';
  if (verified && p.profit_inr !== null && p.profit_inr !== undefined) {
    profitText = completed ? fmtInr(p.profit_inr) : `${fmtInr(p.profit_inr)} (not final: order was not completed)`;
  }
  const fields = [
    field('Order ID', p.order_ref, true),
    field('Customer', p.customer_name, true),
    field('Service', p.service_name, true),
    field('Quantity', String(p.quantity), true),
    field('Status', p.status, true),
    field('Customer amount charged', fmtInr(p.revenue_inr), true),
    field('Refunded', fmtInr(p.refunds_inr ?? 0), true),
    field('Realized revenue', fmtInr(p.realized_inr), true),
    field('Actual provider cost', costText(p), false),
    field('Actual profit', completed ? profitText : (verified ? profitText : 'Not calculated'), true),
    field('Profit margin', completed && verified ? margin : (verified ? margin : 'Not calculated'), true),
    field(completed ? 'Completed at' : 'Closed at', fmtTime(p.closed_at), false),
  ];
  if (!completed) {
    fields.push(field('Notice', 'This order did not complete. It is not a completed sale and must not be counted as completed profit.', false));
  }
  if (p.status === 'PARTIAL') {
    fields.push(field('Partial order', 'No partial refund is recorded in the ledger for this order. Revenue may include undelivered quantity.', false));
  }
  if (p.refund_exceeds_revenue) {
    fields.push(field('Notice', 'Refunds exceed the customer charge in the ledger. Check this order before relying on the figures.', false));
  }
  if (p.fx_source === 'closure_rate_fallback') {
    fields.push(field('FX warning', 'No exchange rate was stored when the supplier charge was recorded. The closure rate was used, so the INR cost is approximate.', false));
  }
  if (p.fx_rate && p.provider_currency === 'USD') {
    fields.push(field('Exchange rate used', `₹${Number(p.fx_rate).toFixed(2)} per USD (rate at closure)`, false));
  }
  const title = completed ? '💰 Order profit · completed' : `⚠️ Order closed · ${p.status}`;
  return {
    title,
    color: completed ? COLORS.ok : COLORS.warn,
    fields,
    footer: { text: 'InstaSMM · Cost & profit logs' },
    timestamp: new Date(Number(p.closed_at)).toISOString(),
  };
}

const AUTH_EVENTS = {
  login: { label: 'Customer login', icon: '🔐', tone: 'ok' },
  logout: { label: 'Customer logout', icon: '🚪', tone: 'muted' },
  failed_login: { label: 'Customer login failed', icon: '⛔', tone: 'bad' },
  failed_client_login: { label: 'Customer login failed (admin account used the customer portal)', icon: '⛔', tone: 'bad' },
  blocked_banned_login: { label: 'Customer login blocked (account disabled)', icon: '🚫', tone: 'bad' },
  admin_login: { label: 'Admin login', icon: '🛡️', tone: 'info' },
  admin_logout: { label: 'Admin logout', icon: '🚪', tone: 'muted' },
  failed_admin_login: { label: 'Admin login failed', icon: '⛔', tone: 'bad' },
  blocked_admin_login: { label: 'Admin login blocked (account disabled)', icon: '🚫', tone: 'bad' },
  admin_login_rate_limited: { label: 'Admin login rate-limited', icon: '⏳', tone: 'warn' },
};
export const AUTH_ACTIONS = Object.freeze(Object.keys(AUTH_EVENTS));

export function buildAuthEmbed(p) {
  const spec = AUTH_EVENTS[p.action];
  return {
    title: `${spec.icon} ${spec.label}`,
    color: COLORS[spec.tone],
    fields: [
      field('User ID', p.user_id == null ? 'unknown' : String(p.user_id), true),
      field('Account', maskEmail(p.email), true),
      field('Event', spec.label, true),
      field('Time', fmtTime(p.at), false),
    ],
    footer: { text: 'InstaSMM · Login / logout logs' },
    timestamp: new Date(Number(p.at)).toISOString(),
  };
}

export function buildTestEmbed(kind, now = Date.now()) {
  return {
    title: '🧪 InstaSMM test message',
    color: COLORS.info,
    description: `This is a test message for **${CHANNEL_KINDS[kind] || kind}**. No order, customer or payment data is included.`,
    footer: { text: 'InstaSMM · Test' },
    timestamp: new Date(Number(now)).toISOString(),
  };
}

// ---- duplicates prevented ---------------------------------------------------
// Counts events that were refused because the same event was already recorded.
// Shown on the Discord health dashboard.
function incrementDupes(db, n = 1) {
  try {
    const cur = Number(getS(db, K.dupes)) || 0;
    setS(db, K.dupes, cur + n);
  } catch { /* best effort */ }
}
export function noteDuplicate(db) { incrementDupes(db, 1); }

// ---- enqueue ----------------------------------------------------------------
function channelReady(db, kind) {
  return getS(db, chKey(kind, 'enabled')) === '1' && validChannelId(getS(db, chKey(kind, 'channel_id')) || '');
}

// A stored payload is either one embed (older rows) or a full message body
// ({ embeds, components }). Embeds never carry an "embeds" key, so this is unambiguous.
export function messageBody(payload) {
  return Array.isArray(payload?.embeds) ? payload : { embeds: [payload] };
}

function enqueue(db, { idemKey, kind, event, embed, now, orderId = null, userId = null }) {
  const channelId = getS(db, chKey(kind, 'channel_id')) || null;
  const r = db.prepare(
    `INSERT INTO discord_outbox (idem_key, kind, event, payload_json, status, attempts, next_attempt_at, created_at, updated_at, channel_id, order_id, user_id)
     VALUES (?,?,?,?,'pending',0,?,?,?,?,?,?) ON CONFLICT (idem_key) DO NOTHING`
  ).run(idemKey, kind, event, JSON.stringify(embed), now, now, now, channelId,
    orderId === null || orderId === undefined ? null : String(orderId),
    userId === null || userId === undefined ? null : Number(userId));
  const inserted = Number(r.changes) === 1;
  // The unique idempotency key stopped a duplicate. Count it for the health card.
  if (!inserted) incrementDupes(db, 1);
  return inserted;
}

function orderRow(db, orderId) {
  return db.prepare(
    `SELECT o.id, o.order_ref, o.user_id, o.service_id, o.provider_id, o.quantity, o.status, o.created_at,
            o.price_inr, o.discount_inr, o.provider_charge, o.provider_currency, o.provider_fx_rate,
            u.name AS user_name, s.name AS service_name, p.name AS provider_name, p.adapter AS provider_adapter,
            p.currency AS provider_default_currency
     FROM orders o
     LEFT JOIN users u ON u.id = o.user_id
     LEFT JOIN services s ON s.id = o.service_id
     LEFT JOIN providers p ON p.id = o.provider_id
     WHERE o.id = ?`
  ).get(orderId);
}

// The customer's real debit for an order (ledger), in paise, positive.
function debitInr(db, o) {
  const d = db.prepare("SELECT amount_inr FROM transactions WHERE type='order' AND ref_id=? AND user_id=? LIMIT 1").get(o.id, o.user_id);
  return d ? (-Number(d.amount_inr) || 0) : null; // || 0 avoids -0 for zero-value orders
}

function customerName(o) {
  return o.user_name ? String(o.user_name).slice(0, 80) : `Customer #${o.user_id}`;
}

export function enqueueOrderCreated(db, orderId, now = Date.now()) {
  const o = orderRow(db, orderId);
  if (!o) return { queued: false, reason: 'no_order' };
  if (!channelReady(db, 'order')) return { queued: false, reason: 'disabled' };
  const charged = debitInr(db, o);
  const embed = buildOrderCreatedEmbed({
    order_ref: o.order_ref,
    user_id: o.user_id,
    customer_name: customerName(o),
    service_name: o.service_name || 'Service removed',
    service_id: o.service_id,
    provider_name: o.provider_name || 'Provider removed',
    quantity: o.quantity,
    charged_inr: charged ?? (Number(o.price_inr) - Number(o.discount_inr || 0)),
    status: o.status,
    created_at: o.created_at,
  });
  return { queued: enqueue(db, { idemKey: `order:${o.id}`, kind: 'order', event: 'order_created', embed, now, orderId: o.order_ref, userId: o.user_id }) };
}

// An INR deposit the customer marked "I Have Paid". The alert tells the owner
// which UPI payment to look for (the order ID is the UPI payment note). It never
// credits anything: verification stays a manual admin step.
export function buildInrClaimEmbed(p) {
  return {
    author: AUTHOR,
    title: '💸 INR payment claimed: check your UPI app',
    description: `Customer says they paid **${fmtInr(p.total_paise)}**. Look for note **${clip(p.order_id || 'n/a', 60)}** in your UPI app.`,
    color: COLORS.warn,
    fields: [
      field('Deposit #', String(p.deposit_id), true),
      field('UPI ID (receiving)', p.upi_id || 'Not set', true),
      field('Paynote', p.order_id || 'Not available', true),
      field('Invoice', p.invoice_ref || 'Not given by customer', true),
      field('Customer ID', String(p.user_id), true),
      field('Account', maskEmail(p.email), true),
      field('Customer pays', fmtInr(p.total_paise), true),
      field('Wallet credit', fmtInr(p.credit_paise), true),
      field('Customer surcharge', fmtInr(p.surcharge_paise), true),
      field('Claimed', fmtTime(p.claimed_at), false),
      field('Next step', 'Confirm the UPI payment with this Paynote in your UPI app, then verify the deposit in Admin → INR deposits. Nothing is credited until you verify.', false),
    ],
    footer: { text: 'InstaSMM · INR payment confirmations' },
    timestamp: new Date(Number(p.claimed_at)).toISOString(),
  };
}

// The three decision buttons under an INR alert. custom_id carries only the
// deposit number and the action; the server re-checks everything on click.
export function inrDecisionRow(depositId) {
  const id = Number(depositId);
  return [{
    type: 1,
    components: [
      { type: 2, style: 3, label: 'Approved', custom_id: `inr:${id}:approve` },
      { type: 2, style: 1, label: 'Different amount', custom_id: `inr:${id}:amount` },
      { type: 2, style: 4, label: 'Denied', custom_id: `inr:${id}:deny` },
    ],
  }];
}

// The alert after a decision (or a different-amount report). Same fields as the claim alert.
export function buildInrDecisionEmbed(p) {
  const fields = [
    field('Deposit #', String(p.deposit_id), true),
    field('UPI ID (receiving)', p.upi_id || 'Not set', true),
    field('Paynote', p.order_id || 'Not available', true),
    field('Invoice', p.invoice_ref || 'Not given by customer', true),
    field('Customer ID', String(p.user_id), true),
    field('Account', maskEmail(p.email), true),
    field('Customer pays', fmtInr(p.total_paise), true),
    field('Wallet credit', fmtInr(p.credit_paise), true),
    field('Decision', p.result, false),
  ];
  if (p.note) fields.push(field('Note', p.note, false));
  fields.push(field('Updated', fmtTime(p.at), false));
  return {
    author: AUTHOR,
    title: p.title,
    description: clip(p.result, 300),
    color: p.color,
    fields,
    footer: { text: 'InstaSMM · INR payment confirmations' },
    timestamp: new Date(Number(p.at)).toISOString(),
  };
}

export function enqueueInrClaim(db, { depositId, upiId = '', now = Date.now() }) {
  const d = db.prepare(
    `SELECT d.id, d.user_id, d.credit_paise, d.total_paise, d.surcharge_paise, d.order_id, d.invoice_ref, d.status, u.email
     FROM inr_deposits d LEFT JOIN users u ON u.id = d.user_id WHERE d.id = ?`
  ).get(depositId);
  if (!d) return { queued: false, reason: 'no_deposit' };
  if (!channelReady(db, 'inr')) return { queued: false, reason: 'disabled' };
  const embed = buildInrClaimEmbed({
    deposit_id: d.id,
    order_id: d.order_id,
    invoice_ref: d.invoice_ref,
    upi_id: upiId,
    user_id: d.user_id,
    email: d.email,
    total_paise: Number(d.total_paise),
    credit_paise: Number(d.credit_paise),
    surcharge_paise: Number(d.surcharge_paise),
    claimed_at: now,
  });
  // One alert per deposit: a repeated claim click never posts twice.
  const message = { embeds: [embed], components: inrDecisionRow(d.id) };
  return { queued: enqueue(db, { idemKey: `inr_claim:${d.id}`, kind: 'inr', event: 'inr_claim', embed: message, now, orderId: d.order_id, userId: d.user_id }) };
}

// ---- financial calculation (realized, from the ledger) ----------------------
export function readFxRate(db) {
  const n = Number(getS(db, 'exchange_rate'));
  return Number.isFinite(n) && n > 0 ? n : NaN;
}

// Exchange rate to store with a supplier charge (INR per USD). Only USD charges need one.
export function fxForCharge(db, currency, charge) {
  if (String(currency || '').toUpperCase() !== 'USD') return null;
  if (charge === null || charge === undefined || !Number.isFinite(Number(charge))) return null;
  const r = readFxRate(db);
  return Number.isFinite(r) ? r : null;
}

export function calcFinancials(db, o, status, fxRate = readFxRate(db)) {
  const revenue = debitInr(db, o);
  const refunds = Number(db.prepare("SELECT COALESCE(SUM(amount_inr),0) AS s FROM transactions WHERE type='refund' AND ref_id=?").get(o.id).s);
  const base = { revenue_inr: revenue, refunds_inr: refunds };
  if (revenue === null) {
    return { ...base, realized_inr: null, cost_status: 'no_ledger', cost_inr: null, provider_charge: null, provider_currency: o.provider_currency || null, fx_rate: null, profit_inr: null, margin_pct: null };
  }
  const realized = revenue - refunds;
  const currency = String(o.provider_currency || o.provider_default_currency || '').toUpperCase() || null;
  let costStatus = 'verified';
  let costInr = null;
  let fx = null;
  let fxSource = null;
  if (o.provider_adapter === 'demo') {
    costStatus = 'demo_unverified';
  } else if (o.provider_charge === null || o.provider_charge === undefined || !Number.isFinite(Number(o.provider_charge))) {
    costStatus = 'missing';
  } else if (currency === 'USD') {
    // Prefer the rate stored when the supplier charge was recorded (historical).
    // Otherwise use the rate at closure and label it, so the INR cost is marked approximate.
    const stored = Number(o.provider_fx_rate);
    if (Number.isFinite(stored) && stored > 0) { fx = stored; fxSource = 'stored_at_charge'; }
    else if (Number.isFinite(fxRate) && fxRate > 0) { fx = fxRate; fxSource = 'closure_rate_fallback'; }
    if (fx === null) costStatus = 'unsupported_currency';
    else costInr = Math.round(Number(o.provider_charge) * 100 * fx); // cents × INR per USD = paise
  } else if (currency === 'INR') {
    costInr = Math.round(Number(o.provider_charge) * 100);
  } else {
    costStatus = 'unsupported_currency';
  }
  const verified = costStatus === 'verified' && costInr !== null;
  const profit = verified ? realized - costInr : null;
  const margin = verified && realized > 0 ? Math.round((profit / realized) * 10000) / 100 : null;
  return {
    ...base,
    realized_inr: realized,
    cost_status: costStatus,
    cost_inr: costInr,
    provider_charge: o.provider_charge == null ? null : Number(o.provider_charge),
    provider_currency: currency,
    fx_rate: fx,
    fx_source: fxSource,
    refund_exceeds_revenue: revenue !== null && refunds > revenue,
    profit_inr: profit,
    margin_pct: margin,
  };
}

// Called once per closure. The snapshot insert is the guard: a repeated call for
// the same (order, status) changes nothing and queues nothing.
export function recordOrderClosed(db, orderId, status, now = Date.now()) {
  if (!CLOSED_STATUSES.includes(status)) return { recorded: false, reason: 'not_closed' };
  const o = orderRow(db, orderId);
  if (!o) return { recorded: false, reason: 'no_order' };
  const f = calcFinancials(db, o, status);
  const ins = db.prepare(
    `INSERT INTO order_financial_snapshots
       (order_id, order_ref, status, revenue_inr, refunds_inr, realized_inr, cost_status, cost_inr,
        provider_charge, provider_currency, fx_rate, profit_inr, margin_pct, closed_at, fx_source)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT (order_id, status) DO NOTHING`
  ).run(o.id, o.order_ref, status, f.revenue_inr, f.refunds_inr, f.realized_inr, f.cost_status, f.cost_inr,
    f.provider_charge, f.provider_currency, f.fx_rate, f.profit_inr, f.margin_pct, now, f.fx_source ?? null);
  if (Number(ins.changes) !== 1) return { recorded: false, reason: 'already_recorded' };
  if (!channelReady(db, 'profit')) return { recorded: true, queued: false, reason: 'disabled', financials: f };
  const embed = buildOrderClosedEmbed({
    order_ref: o.order_ref,
    customer_name: customerName(o),
    service_name: o.service_name || 'Service removed',
    quantity: o.quantity,
    status,
    closed_at: now,
    ...f,
  });
  const queued = enqueue(db, {
    idemKey: `close:${o.id}:${status}`,
    kind: 'profit',
    event: status === 'COMPLETED' ? 'profit_completed' : 'order_closed',
    embed,
    now,
    orderId: o.order_ref,
    userId: o.user_id,
  });
  return { recorded: true, queued, financials: f };
}

// Login / logout / admin events, from the security log. The caller passes the
// security_logs row id, which makes the idempotency key unique per event.
export function onSecurityEvent(db, entry, now = Date.now()) {
  if (!AUTH_ACTIONS.includes(entry.action)) return { queued: false, reason: 'not_auth' };
  if (!channelReady(db, 'auth')) return { queued: false, reason: 'disabled' };
  const embed = buildAuthEmbed({
    action: entry.action,
    user_id: entry.userId ?? null,
    email: entry.email ?? null,
    at: entry.at ?? now,
  });
  const queued = enqueue(db, {
    idemKey: `auth:${Number(entry.id) > 0 ? entry.id : randomUUID()}`,
    kind: 'auth',
    event: entry.action,
    embed,
    now,
    userId: entry.userId ?? null,
  });
  return { queued };
}

// ---- outbox delivery ---------------------------------------------------------
export function retryDelayMs(attempts, retryAfterMs = null) {
  if (retryAfterMs !== null && retryAfterMs !== undefined) {
    return Math.min(RETRY_AFTER_CAP_MS, Math.max(1000, retryAfterMs));
  }
  return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

export async function deliverDueEvents(db, opts = {}) {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const instanceId = opts.instanceId ?? 'instance';
  const batch = opts.batch ?? 10;
  const leaseMs = opts.leaseMs ?? 60 * 1000;
  const maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS;
  const summary = { delivered: 0, retried: 0, failed: 0, skipped: 0, deferred: 0 };

  const t = now();
  const due = db.prepare(
    `SELECT id, kind, payload_json, attempts FROM discord_outbox
     WHERE (status='pending' AND next_attempt_at <= ?) OR (status='sending' AND lease_until < ?)
     ORDER BY id ASC LIMIT ?`
  ).all(t, t, batch);
  if (!due.length) return summary;

  // Admin switched the bot off: events wait in the queue. They are not dropped.
  if (getS(db, K.enabled) === '0') return { ...summary, deferred: due.length };
  const token = usableToken(db, env);
  if (!token) {
    // Bot not connected: events wait. They are not dropped and not sent.
    return { ...summary, deferred: due.length };
  }

  for (const row of due) {
    const at = now();
    const claim = db.prepare(
      `UPDATE discord_outbox SET status='sending', lease_until=?, lease_owner=?, attempts=attempts+1, updated_at=?
       WHERE id=? AND ((status='pending' AND next_attempt_at <= ?) OR (status='sending' AND lease_until < ?))`
    ).run(at + leaseMs, instanceId, at, row.id, at, at);
    if (Number(claim.changes) !== 1) continue; // another instance took this row

    if (!channelReady(db, row.kind)) {
      db.prepare("UPDATE discord_outbox SET status='skipped', last_error='Channel disabled or not configured.', lease_until=NULL, lease_owner=NULL, updated_at=? WHERE id=?")
        .run(at, row.id);
      summary.skipped++;
      continue;
    }
    const channelId = getS(db, chKey(row.kind, 'channel_id'));
    const attempts = row.attempts + 1;
    try {
      const payload = JSON.parse(row.payload_json);
      const msg = await discordJson({
        method: 'POST', route: `/channels/${channelId}/messages`, token,
        body: messageBody(payload), apiBase: opts.apiBase, fetchImpl: opts.fetchImpl,
      });
      db.prepare(
        `UPDATE discord_outbox SET status='delivered', discord_message_id=?, delivered_at=?, last_error=NULL,
                lease_until=NULL, lease_owner=NULL, updated_at=? WHERE id=?`
      ).run(String(msg?.id ?? ''), now(), now(), row.id);
      try { setS(db, K.lastSyncAt, now()); } catch { /* best effort */ }
      summary.delivered++;
    } catch (err) {
      const message = clip(err.message || 'Delivery failed.', 300);
      if (err instanceof DiscordError && err.status === 401) setS(db, K.botStatus, 'invalid_token');
      if (err instanceof DiscordError && (err.status === 403 || err.status === 404)) {
        setChannelResult(db, row.kind, mapChannelError(err, { send: true }), message, now());
      }
      // Bot token, channel or permission problems are fixable by an admin. The event
      // waits (pending, retried hourly) instead of being lost. Stop this tick: every
      // other row would fail the same way.
      const configProblem = err instanceof DiscordError && [401, 403, 404].includes(err.status);
      const permanent = !(err instanceof DiscordError) ? true : !err.retryable;
      if (configProblem) {
        db.prepare("UPDATE discord_outbox SET status='pending', next_attempt_at=?, last_error=?, lease_until=NULL, lease_owner=NULL, updated_at=? WHERE id=?")
          .run(now() + BACKOFF_CAP_MS, message, now(), row.id);
        summary.retried++;
        break;
      }
      if (permanent) {
        db.prepare("UPDATE discord_outbox SET status='failed', last_error=?, lease_until=NULL, lease_owner=NULL, updated_at=? WHERE id=?")
          .run(message, now(), row.id);
        summary.failed++;
      } else if (attempts >= maxAttempts) {
        db.prepare("UPDATE discord_outbox SET status='failed', last_error=?, lease_until=NULL, lease_owner=NULL, updated_at=? WHERE id=?")
          .run(`Gave up after ${attempts} attempts: ${message}`.slice(0, 300), now(), row.id);
        summary.failed++;
      } else {
        const next = now() + retryDelayMs(attempts, err.retryAfterMs ?? null);
        db.prepare("UPDATE discord_outbox SET status='pending', next_attempt_at=?, last_error=?, lease_until=NULL, lease_owner=NULL, updated_at=? WHERE id=?")
          .run(next, message, now(), row.id);
        summary.retried++;
        // Discord rate limit: stop this tick. Rows not yet claimed stay pending.
        if (err instanceof DiscordError && err.status === 429) break;
      }
    }
  }
  return summary;
}

// Delivered rows older than 30 days are removed. Failed and skipped rows are
// kept as an audit trail.
export function pruneDelivered(db, now = Date.now(), keepMs = 30 * 24 * 60 * 60 * 1000) {
  const r = db.prepare("DELETE FROM discord_outbox WHERE status='delivered' AND delivered_at < ?").run(now - keepMs);
  return Number(r.changes);
}

// Failed and skipped rows are kept for audit for 90 days, then removed.
export function pruneClosedFailures(db, now = Date.now(), keepMs = 90 * 24 * 60 * 60 * 1000) {
  const r = db.prepare("DELETE FROM discord_outbox WHERE status IN ('failed','skipped') AND updated_at < ?").run(now - keepMs);
  return Number(r.changes);
}

// ---- guild (server) -----------------------------------------------------------
export function saveGuild(db, input = {}, env = process.env) {
  if (typeof input.guild_id === 'number') throw new DiscordLogError(400, 'Send the server ID as text, not a number.');
  const id = String(input.guild_id ?? '').trim();
  if (id && !validChannelId(id)) {
    throw new DiscordLogError(400, 'Server (Guild) ID must be 17 to 20 digits. Right-click the server → Copy Server ID.');
  }
  setS(db, K.guildId, id);
  delS(db, K.guildName);
  delS(db, K.guildCheckedAt);
  delS(db, K.guildError);
  setS(db, K.guildStatus, id ? 'not_checked' : 'not_set');
  return readConfig(db, env);
}

function mapGuildError(err) {
  if (err.status === 401) return 'invalid_token';
  if (err.status === 403) return 'no_access';
  if (err.status === 404) return 'not_found';
  if (!err.status || err.status === 429 || err.status >= 500) return 'unreachable';
  return 'error';
}

export async function checkGuild(db, env = process.env, opts = {}) {
  const id = getS(db, K.guildId) || '';
  if (!validChannelId(id)) throw new DiscordLogError(400, 'Save a valid Server (Guild) ID first.');
  const token = loadToken(db, env);
  const now = opts.now ?? Date.now();
  try {
    const g = await discordJson({ method: 'GET', route: `/guilds/${id}`, token, apiBase: opts.apiBase, fetchImpl: opts.fetchImpl });
    setS(db, K.guildName, String(g?.name ?? '').slice(0, 100));
    setS(db, K.guildStatus, 'ok');
    setS(db, K.guildCheckedAt, now);
    delS(db, K.guildError);
    return { ok: true, status: 'ok', name: String(g?.name ?? '').slice(0, 100) };
  } catch (err) {
    const status = mapGuildError(err);
    const message = status === 'no_access' || status === 'not_found'
      ? 'The bot is not in this server. Invite it, then check again.'
      : err.message;
    setS(db, K.guildStatus, status);
    setS(db, K.guildCheckedAt, now);
    setS(db, K.guildError, message);
    return { ok: false, status, error: message };
  }
}

// ---- activity log (connection and configuration events) ----------------------
// Never stores a token, an authorization header or a full API response.
export function recordActivity(db, { event, action, status = 'ok', guildId = null, channelId = null, actor = null, detail = null, error = null, now = Date.now() }) {
  try {
    db.prepare(
      `INSERT INTO discord_activity (event, action, status, guild_id, channel_id, actor, detail, error, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).run(String(event).slice(0, 60), String(action).slice(0, 200), String(status).slice(0, 20),
      guildId ? String(guildId).slice(0, 32) : null, channelId ? String(channelId).slice(0, 32) : null,
      actor ? String(actor).slice(0, 120) : null, detail ? String(detail).slice(0, 500) : null,
      error ? String(error).slice(0, 500) : null, now);
    return true;
  } catch { return false; }
}

// ---- unified event log -------------------------------------------------------
const ACTION_LABELS = {
  order_created: 'New order notification',
  profit_completed: 'Profit report',
  order_closed: 'Order closed notice',
  inr_claim: 'INR payment claim',
};
const SUCCESS = ['delivered', 'handled', 'ok'];
const FAILED = ['failed', 'error', 'skipped', 'rejected'];
const PENDING = ['pending', 'sending'];
const SOURCES = ['notification', 'command', 'connection'];
const FILTERS = ['all', 'notification', 'command', 'connection', 'success', 'failed', 'pending'];
const STATUS_GROUP = { success: SUCCESS, failed: FAILED, pending: PENDING };
const clampInt = (v, min, max, dflt) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.trunc(n)));
};

function currentChannel(db, kind) {
  try { return getS(db, chKey(kind, 'channel_id')) || null; } catch { return null; }
}

// One page of the unified Discord log, newest first. Bounded read (2000 recent rows
// per source) so the admin page stays fast on a large queue.
export function listDiscordEvents(db, query = {}, env = process.env) {
  const type = String(query.type || 'all').toLowerCase();
  if (!FILTERS.includes(type)) throw new DiscordLogError(400, 'Unknown log filter.');
  const page = clampInt(query.page, 1, 100000, 1);
  const limit = clampInt(query.limit, 1, 100, 25);
  const from = query.from === undefined || query.from === '' ? null : Number(query.from);
  const to = query.to === undefined || query.to === '' ? null : Number(query.to);
  if (from !== null && !Number.isFinite(from)) throw new DiscordLogError(400, 'The start date is not valid.');
  if (to !== null && !Number.isFinite(to)) throw new DiscordLogError(400, 'The end date is not valid.');
  if (from !== null && to !== null && from > to) throw new DiscordLogError(400, 'The start date is after the end date.');
  const search = String(query.search || '').trim().toLowerCase().slice(0, 100);
  const wantSource = SOURCES.includes(type) ? type : null;
  const statuses = STATUS_GROUP[type] || null;
  const cfg = readConfig(db, env);
  const guildId = cfg.guild.id;
  const items = [];

  const keep = (it) => {
    if (from !== null && it.created_at < from) return false;
    if (to !== null && it.created_at > to) return false;
    if (statuses && !statuses.includes(it.status)) return false;
    if (search) {
      const hay = [it.event, it.action, it.status, it.order_id, it.user_id, it.channel_id, it.guild_id, it.error, it.actor, it.event_id]
        .filter((v) => v !== null && v !== undefined).join(' ').toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  };

  if (!wantSource || wantSource === 'notification') {
    const rows = db.prepare(
      `SELECT id, idem_key, kind, event, status, attempts, channel_id, order_id, user_id, last_error, created_at, updated_at, delivered_at
       FROM discord_outbox ORDER BY id DESC LIMIT 2000`
    ).all();
    for (const r of rows) {
      const status = String(r.status);
      const it = {
        source: 'notification',
        event_id: `outbox:${r.id}`,
        raw_id: Number(r.id),
        event: r.event,
        action: ACTION_LABELS[r.event] || AUTH_EVENTS[r.event]?.label || `Notification (${r.kind})`,
        status,
        created_at: Number(r.created_at),
        last_attempt_at: Number(r.updated_at),
        delivered_at: r.delivered_at == null ? null : Number(r.delivered_at),
        attempts: Number(r.attempts) || 0,
        retry_count: Math.max(0, (Number(r.attempts) || 0) - (status === 'delivered' ? 1 : 0)),
        guild_id: guildId,
        channel_id: r.channel_id || currentChannel(db, r.kind),
        order_id: r.order_id || null,
        user_id: r.user_id == null ? null : Number(r.user_id),
        actor: null,
        error: r.last_error || null,
        can_retry: status === 'failed' || status === 'skipped',
      };
      if (keep(it)) items.push(it);
    }
  }

  if (!wantSource || wantSource === 'command') {
    const rows = db.prepare(
      `SELECT id, interaction_id, type, custom_id, actor, outcome, latency_ms, created_at
       FROM discord_interaction_log ORDER BY id DESC LIMIT 2000`
    ).all();
    for (const r of rows) {
      const it = {
        source: 'command',
        event_id: `interaction:${r.interaction_id}`,
        raw_id: Number(r.id),
        event: r.custom_id || `interaction_type_${r.type}`,
        action: r.custom_id ? `Button: ${r.custom_id}` : `Interaction type ${r.type}`,
        status: r.outcome === 'duplicate' ? 'duplicate' : r.outcome === 'handled' ? 'handled' : String(r.outcome),
        created_at: Number(r.created_at),
        last_attempt_at: Number(r.created_at),
        attempts: 0,
        retry_count: 0,
        guild_id: guildId,
        channel_id: null,
        order_id: null,
        user_id: null,
        actor: r.actor || null,
        error: r.outcome === 'error' ? 'The handler failed. See server logs.' : null,
        can_retry: false,
      };
      if (keep(it)) items.push(it);
    }
  }

  if (!wantSource || wantSource === 'connection') {
    const rows = db.prepare(
      `SELECT id, event, action, status, guild_id, channel_id, actor, detail, error, created_at
       FROM discord_activity ORDER BY id DESC LIMIT 2000`
    ).all();
    for (const r of rows) {
      const it = {
        source: 'connection',
        event_id: `activity:${r.id}`,
        raw_id: Number(r.id),
        event: r.event,
        action: r.action,
        status: r.status,
        created_at: Number(r.created_at),
        last_attempt_at: Number(r.created_at),
        attempts: 0,
        retry_count: 0,
        guild_id: r.guild_id || guildId,
        channel_id: r.channel_id || null,
        order_id: null,
        user_id: null,
        actor: r.actor || null,
        error: r.error || null,
        detail: r.detail || null,
        can_retry: false,
      };
      if (keep(it)) items.push(it);
    }
  }

  items.sort((a, b) => (b.created_at - a.created_at) || (b.raw_id - a.raw_id));
  const total = items.length;
  const pages = Math.max(1, Math.ceil(total / limit));
  const start = (page - 1) * limit;
  return { items: items.slice(start, start + limit), total, page, pages, limit, filter: type };
}

// ---- health -----------------------------------------------------------------
function one(db, sql, ...args) { return db.prepare(sql).get(...args) || {}; }

export function healthSnapshot(db, env = process.env, now = Date.now()) {
  const cfg = readConfig(db, env);
  const counts = one(db,
    `SELECT COUNT(*) total,
            SUM(CASE WHEN status='delivered' THEN 1 ELSE 0 END) delivered,
            SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) failed,
            SUM(CASE WHEN status IN ('pending','sending') THEN 1 ELSE 0 END) pending,
            SUM(CASE WHEN status='skipped' THEN 1 ELSE 0 END) skipped
     FROM discord_outbox`);
  const lastDelivered = one(db, "SELECT MAX(delivered_at) m FROM discord_outbox WHERE status='delivered'").m;
  const lastError = one(db, "SELECT last_error, updated_at FROM discord_outbox WHERE last_error IS NOT NULL ORDER BY updated_at DESC LIMIT 1");
  const failedCount = Number(counts.failed) || 0;
  const pendingCount = Number(counts.pending) || 0;

  const badGuild = ['not_found', 'no_access', 'wrong_guild', 'error', 'invalid_token'].includes(cfg.guild.status);
  const actionNeeded = ['invalid_token', 'error'].includes(cfg.bot.status) || badGuild;
  let status = 'healthy';
  if (!cfg.bot.enabled) status = 'disabled';
  else if (!cfg.bot.token_saved) status = 'not_configured';
  else if (actionNeeded) status = 'action_needed';
  else if (cfg.bot.status !== 'connected' || (cfg.guild.id && cfg.guild.status !== 'ok')) status = 'degraded';
  else if (failedCount > 0) status = 'degraded';

  const lastOk = lastDelivered ? Number(lastDelivered) : null;
  return {
    status,
    checked_at: now,
    bot_online: cfg.bot.status === 'connected',
    api_connectivity: cfg.bot.status === 'connected' ? 'connected'
      : cfg.bot.status === 'invalid_token' ? 'auth_failed'
        : cfg.bot.status === 'unreachable' ? 'unreachable' : 'unknown',
    guild_connected: cfg.guild.id ? cfg.guild.status === 'ok' : null,
    key_configured: cfg.key_configured,
    events_processed: Number(counts.total) || 0,
    events_delivered: Number(counts.delivered) || 0,
    failed_events: failedCount,
    skipped_events: Number(counts.skipped) || 0,
    pending_notifications: pendingCount,
    duplicates_prevented: Number(getS(db, K.dupes)) || 0,
    last_successful_event: lastOk || cfg.bot.last_ok_at || null,
    last_sync_at: cfg.sync.last_sync_at || null,
    last_error: cfg.bot.error || cfg.guild.error || (lastError.last_error
      ? { message: String(lastError.last_error), at: Number(lastError.updated_at) }
      : null),
  };
}

// ---- manual retry of a failed event -----------------------------------------
// Only failed or skipped notifications can be retried. A delivered row can never be
// sent again, so a retry cannot create a duplicate message.
export function retryFailedEvent(db, eventId, now = Date.now()) {
  const m = /^outbox:(\d{1,12})$/.exec(String(eventId || ''));
  if (!m) throw new DiscordLogError(400, 'Only a failed notification can be retried.');
  const id = Number(m[1]);
  const row = db.prepare('SELECT id, status FROM discord_outbox WHERE id=?').get(id);
  if (!row) throw new DiscordLogError(404, 'Event not found.');
  if (!['failed', 'skipped'].includes(String(row.status))) {
    throw new DiscordLogError(409, 'This event is not in the failed queue. It was not sent again.');
  }
  db.prepare(
    `UPDATE discord_outbox SET status='pending', attempts=0, next_attempt_at=?, last_error=NULL,
            lease_until=NULL, lease_owner=NULL, updated_at=? WHERE id=?`
  ).run(now, now, id);
  return { ok: true, id, status: 'pending' };
}

export function pruneActivity(db, now = Date.now(), keepMs = 90 * 24 * 60 * 60 * 1000) {
  try { return Number(db.prepare('DELETE FROM discord_activity WHERE created_at < ?').run(now - keepMs).changes); }
  catch { return 0; }
}

import { pruneInteractions } from './discordInteractionLog.js';
let workerTimer = null;
export function startDiscordWorker(db, opts = {}) {
  if (workerTimer) return false;
  const interval = opts.intervalMs ?? 15 * 1000;
  let last = 0;
  const run = () => {
    deliverDueEvents(db, opts).catch((e) => console.error('[discord-logs] worker error:', clip(e.message, 200)));
    if (Date.now() - last > 60 * 60 * 1000) { last = Date.now(); try { pruneDelivered(db); pruneClosedFailures(db); pruneInteractions(db); pruneActivity(db); } catch { /* best effort */ } }
  };
  workerTimer = setInterval(run, interval);
  workerTimer.unref?.();
  return true;
}
export function stopDiscordWorker() {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
}

// Brings the Discord alert in line with a decision made on the website: the decided
// embed replaces the alert and the buttons are removed. Best effort: a failure here
// never affects the decision, which is already saved.
export async function editInrAlert(db, depositId, body, opts = {}) {
  const env = opts.env ?? process.env;
  const row = db.prepare('SELECT discord_message_id FROM discord_outbox WHERE idem_key = ?').get(`inr_claim:${Number(depositId)}`);
  if (!row?.discord_message_id) return { edited: false, reason: 'no-message' };
  const token = usableToken(db, env);
  if (!token) return { edited: false, reason: 'bot-offline' };
  const channelId = getS(db, chKey('inr', 'channel_id'));
  if (!channelId) return { edited: false, reason: 'no-channel' };
  try {
    await discordJson({
      method: 'PATCH', route: `/channels/${channelId}/messages/${row.discord_message_id}`, token,
      body, apiBase: opts.apiBase, fetchImpl: opts.fetchImpl,
    });
    return { edited: true };
  } catch {
    return { edited: false, reason: 'discord-error' };
  }
}
