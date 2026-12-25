// ---------------------------------------------------------------------------
// Hourly PostgreSQL backup → Discord.
//
// Pipeline for one backup (every stage records its own status in db_backups):
//   1. dump      pg_dump --format=custom into data/backups/tmp (read-only; the
//                live database is never modified)
//   2. validate  non-empty file, `pg_restore --list` succeeds, and the number of
//                TABLE DATA entries equals the public table count read just
//                before the dump (a mismatch means a partial or changed dump)
//   3. finalize  atomic rename to data/backups/<name>.dump, status "created"
//   4. deliver   POST to the Discord channel with an embed and the file;
//                status "delivered" only after Discord confirms the message.
//                The local file is removed ONLY after confirmed delivery.
//
// A failed upload keeps the file and marks delivery "failed"; the scheduler
// retries it on later ticks (bounded by maxDeliveryAttempts, then the local
// copy expires after keepFailedMs). Nothing retries forever.
//
// Secrets: the bot token is stored encrypted (secretBox.js), used only in the
// Authorization header, and every error or log line is scrubbed before it is
// stored or printed. Database credentials are passed to pg_dump through the
// child process environment, never on its command line.
//
// Pure of express and of the global DB: everything is injected (see
// createDbBackupService), so the tests can drive it with a real PostgreSQL
// server, a mock Discord API and a fake clock.
// ---------------------------------------------------------------------------
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statfsSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readSecret, secretKeyConfigured } from './secretBox.js';
import { nodePgDump, verifyNodeDump, openPgQuery } from './nodePgDump.js';
import { wantsSsl } from './pgDialect.js';

export const FREQUENCIES_HOURS = Object.freeze([1, 2, 3, 6, 12, 24]);
export const FOOTER_TEXT = 'PostgreSQL archive · Hourly protection · InstaSMM';
const RUNNING_STALE_MS = 2 * 60 * 60 * 1000;   // a "running" row older than this is treated as dead
const DUMP_TIMEOUT_MS = 15 * 60 * 1000;
const LIST_TIMEOUT_MS = 2 * 60 * 1000;
const DISCORD_TIMEOUT_MS = 60 * 1000;
const DISCORD_MAX_UPLOAD_BYTES = 10 * 1024 * 1024 - 256 * 1024; // default bot limit, minus payload margin
const RETRY_AFTER_CAP_MS = 30 * 1000;
const TMP_MAX_AGE_MS = 60 * 60 * 1000;
const FILE_RE = /^(instasmm-db-[0-9TZ-]+-(automatic|manual)|instasmm-\d{8}-\d{6})\.(dump|sql\.gz)$/;

import { DEFAULT_API_BASE, USER_AGENT, describeDiscordStatus, validChannelId, validBotToken } from './discordClient.js';
export { DEFAULT_API_BASE, describeDiscordStatus, validChannelId, validBotToken };

export class BackupError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'BackupError';
    this.status = status;
  }
}

class DiscordError extends Error {
  constructor(message, { retryable = false, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'DiscordError';
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

// Parse a PostgreSQL URL into libpq environment variables. Used only for the
// child process environment.
export function pgEnvFromUrl(url) {
  const u = new URL(url);
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new BackupError(503, 'DATABASE_URL is not a PostgreSQL URL.');
  const env = {
    PGHOST: decodeURIComponent(u.hostname),
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, '')),
    PGSSLMODE: u.searchParams.get('sslmode') || 'prefer',
  };
  const cb = u.searchParams.get('channel_binding');
  if (cb) env.PGCHANNELBINDING = cb;
  return env;
}

// Remove anything that could be a credential from text before it is stored or
// logged: the bot token, the database password and any connection string.
export function scrub(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (s && String(s).length >= 4) out = out.split(String(s)).join('[redacted]');
  }
  out = out.replace(/postgres(ql)?:\/\/\S+/gi, '[database-url]');
  out = out.replace(/Bot\s+[A-Za-z0-9._-]{10,}/g, 'Bot [redacted]');
  return out.slice(0, 500);
}

export function formatSize(bytes) {
  const n = Number(bytes) || 0;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function utcFileStamp(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
}

// The message people see in the channel: a purple card with Status / Trigger /
// Created / Size, the .dump file and a one-line footer (Discord components v2).
export function buildBackupMessage(v) {
  const reason = v.trigger === 'manual' ? 'Manual · Admin request'
    : `Automatic · ${v.frequencyHours === 1 ? 'every hour' : `every ${v.frequencyHours} hours`}`;
  const ts = Math.floor(Number(v.createdAt) / 1000);
  return {
    flags: 1 << 15,
    allowed_mentions: { parse: [] },
    components: [{
      type: 17,
      accent_color: 0x8B5CF6,
      components: [
        { type: 10, content: '## 💾 InstaSMM · Database Backup' },
        { type: 10, content: `**Status** · <a:comp:1562324263715872788> Complete\n**Trigger** · ${reason}\n**Created** · <t:${ts}:F>\n**Size** · ${(Number(v.sizeBytes) / 1024 / 1024).toFixed(2)} MB` },
        { type: 14 },
        { type: 13, file: { url: `attachment://${v.fileName}` } },
        { type: 10, content: '-# PostgreSQL archive • Hourly protection • InstaSMM' },
      ],
    }],
  };
}

export const BACKUP_FAILED_NOTICE = { content: '⚠️ InstaSMM database backup failed. Check the backup service logs.', allowed_mentions: { parse: [] } };

export function buildBackupEmbed(v, { timezone = 'Asia/Kolkata' } = {}) {
  const isManual = v.trigger === 'manual';
  const every = v.frequencyHours === 1 ? 'Every hour' : `Every ${v.frequencyHours} hours`;
  const created = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(new Date(v.createdAt));
  const ok = v.status === 'delivered' || v.status === 'created';
  const fields = [
    { name: 'Status', value: v.status === 'failed' ? '❌ Backup failed' : (v.status === 'delivered' ? '✅ Complete' : '⚠️ Backup created, delivery failed'), inline: true },
    { name: 'Trigger', value: isManual ? 'Manual · Admin request' : `Automatic · ${every}`, inline: true },
    { name: 'Created', value: created, inline: false },
  ];
  if (ok) {
    fields.push({ name: 'Size', value: formatSize(v.sizeBytes), inline: true });
    fields.push({ name: 'Filename', value: `\`${v.fileName}\``, inline: false });
  }
  fields.push({ name: 'Database', value: 'PostgreSQL (pg_dump custom archive)', inline: true });
  if (v.durationMs != null) fields.push({ name: 'Duration', value: `${(v.durationMs / 1000).toFixed(1)} s`, inline: true });
  if (v.errorText) fields.push({ name: 'Error', value: v.errorText.slice(0, 900), inline: false });
  const color = v.status === 'delivered' ? 0x10b981 : (v.status === 'failed' || v.status === 'created' ? 0xef4444 : 0xf59e0b);
  return {
    title: '🗄️ InstaSMM · Database Backup',
    color,
    fields,
    footer: { text: FOOTER_TEXT },
    timestamp: new Date(v.createdAt).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Free bytes available to unprivileged writers on the filesystem holding dir.
function defaultFreeBytes(dir) {
  const s = statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
}

export function createDbBackupService(deps) {
  const {
    db,                                   // { prepare(sql) → { all, get, run } }
    databaseUrl = '',                     // PostgreSQL URL, or '' when not PostgreSQL
    backupDir,                            // absolute path, e.g. <project>/data/backups
    apiBase = DEFAULT_API_BASE,
    fetchImpl = globalThis.fetch,
    env = process.env,
    pgDumpBin = 'pg_dump',
    pgRestoreBin = 'pg_restore',
    psqlBin = 'psql',
    openDumpQuery = (url) => openPgQuery(url, { wantsSsl: wantsSsl(url) }),
    timezone = 'Asia/Kolkata',
    now = () => Date.now(),
    log = (m) => console.log(m),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (t) => clearTimeout(t),
    maxDeliveryAttempts = 10,
    keepFailedMs = 72 * 60 * 60 * 1000,
    retentionRows = 500,
    maxUploadBytes = DISCORD_MAX_UPLOAD_BYTES,
    // Minimum time between repeated failure alerts for one unresolved incident.
    failureNoticeCooldownMs = 4 * 60 * 60 * 1000,
    // Local disk limits. A run refuses to dump when free space is below
    // minFreeBytes or when the local folder already holds maxLocalBytes.
    minFreeBytes = 2 * 1024 ** 3,
    maxLocalBytes = 5 * 1024 ** 3,
    freeBytes = defaultFreeBytes,
    runProcess = defaultRunProcess,
  } = deps;

  const tmpDir = path.join(backupDir, 'tmp');
  let inFlight = null;
  let timer = null;
  let started = false;

  // -- settings (key/value table shared with the rest of the app) -----------
  const getSetting = (key) => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? null;
  const setSetting = (key, value) => db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
  ).run(key, String(value));

  function readConfig() {
    const freq = Number(getSetting('backup_frequency_hours') || 1);
    // Admin-panel values win; the server environment is the fallback so the
    // schedule keeps working on a fresh deploy (BACKUP_CHANNEL_ID / DATABASECHANNEL,
    // BACKUP_DISCORD_TOKEN / DISCORDTOKEN). The token is never stored or returned.
    const channel = String(getSetting('backup_channel_id') || env.BACKUP_CHANNEL_ID || env.DATABASECHANNEL || '').trim();
    const envToken = String(env.BACKUP_DISCORD_TOKEN || env.DISCORDTOKEN || '').trim();
    const tokenEnc = getSetting('backup_token_enc') || (validBotToken(envToken) ? envToken : '');
    const keyOk = secretKeyConfigured(env);
    const tokenSaved = Boolean(tokenEnc);
    const channelValid = validChannelId(channel);
    return {
      enabled: getSetting('backup_enabled') !== '0',
      frequency_hours: FREQUENCIES_HOURS.includes(freq) ? freq : 1,
      channel_id: channelValid ? channel : '',
      channel_valid: channelValid,
      token_saved: tokenSaved,
      token_enc: tokenEnc,
      key_configured: keyOk,
      configured: tokenSaved && channelValid,
      database_is_postgres: Boolean(databaseUrl),
    };
  }

  // Never returns the token or any encrypted form of it.
  function maskedConfig() {
    const c = readConfig();
    return {
      enabled: c.enabled,
      frequency_hours: c.frequency_hours,
      frequency_options: FREQUENCIES_HOURS,
      channel_id: c.channel_id,
      token_saved: c.token_saved,
      key_configured: c.key_configured,
      configured: c.configured,
      database_is_postgres: c.database_is_postgres,
    };
  }

  function saveConfig(patch = {}) {
    const changed = [];
    if (patch.enabled !== undefined) {
      const v = patch.enabled === true || patch.enabled === 'true' || patch.enabled === 1 || patch.enabled === '1';
      setSetting('backup_enabled', v ? '1' : '0');
      changed.push('enabled');
    }
    if (patch.frequency_hours !== undefined) {
      const f = Number(patch.frequency_hours);
      if (!FREQUENCIES_HOURS.includes(f)) throw new BackupError(400, `Frequency must be one of: ${FREQUENCIES_HOURS.join(', ')} hours.`);
      setSetting('backup_frequency_hours', f);
      changed.push('frequency_hours');
    }
    if (patch.channel_id !== undefined) {
      const ch = String(patch.channel_id ?? '').trim();
      if (!validChannelId(ch)) throw new BackupError(400, 'Channel ID must be 17–20 digits (copy it from Discord with Developer Mode on).');
      setSetting('backup_channel_id', ch);
      changed.push('channel_id');
    }
    // Token: blank keeps the saved value. It is never cleared by an empty field.
    const token = String(patch.token ?? '').trim();
    if (token) {
      if (!validBotToken(token)) throw new BackupError(400, 'That does not look like a Discord bot token. Paste the full token from the Developer Portal.');
      setSetting('backup_token_enc', token);
      changed.push('token');
    }
    if (changed.length) log(`[db-backup] configuration updated: ${changed.join(', ')}`);
    if (started) rescheduleAfterConfigChange();
    return maskedConfig();
  }

  // -- history ---------------------------------------------------------------
  const rowToView = (r) => ({
    id: Number(r.id),
    started_at: Number(r.started_at),
    finished_at: r.finished_at == null ? null : Number(r.finished_at),
    trigger: r.trigger,
    status: r.status,
    delivery_status: r.delivery_status,
    file_name: r.file_name,
    size_bytes: r.size_bytes == null ? null : Number(r.size_bytes),
    duration_ms: r.duration_ms == null ? null : Number(r.duration_ms),
    delivery_attempts: Number(r.delivery_attempts || 0),
    delivered_at: r.delivered_at == null ? null : Number(r.delivered_at),
    error: r.error || null,
  });

  function history(limit = 20) {
    const n = Math.min(100, Math.max(1, Number(limit) || 20));
    return db.prepare(
      `SELECT id, started_at, finished_at, trigger, status, delivery_status, file_name, size_bytes,
              duration_ms, delivery_attempts, delivered_at, error
       FROM db_backups ORDER BY id DESC LIMIT ?`
    ).all(n).map(rowToView);
  }

  function status() {
    const cfg = maskedConfig();
    const lastOk = db.prepare("SELECT * FROM db_backups WHERE status='delivered' ORDER BY id DESC LIMIT 1").get();
    const lastFail = db.prepare("SELECT * FROM db_backups WHERE status='failed' OR delivery_status='failed' ORDER BY id DESC LIMIT 1").get();
    const lastAny = db.prepare('SELECT * FROM db_backups WHERE size_bytes IS NOT NULL ORDER BY id DESC LIMIT 1').get();
    const nextRun = getSetting('backup_next_run_at');
    return {
      ...cfg,
      busy: Boolean(inFlight) || hasRecentRunningRow(),
      scheduler_active: started,
      next_run_at: started && nextRun ? Number(nextRun) : null,
      last_success: lastOk ? rowToView(lastOk) : null,
      last_error: lastFail ? { at: Number(lastFail.finished_at || lastFail.started_at), message: lastFail.error, trigger: lastFail.trigger, status: lastFail.status, delivery_status: lastFail.delivery_status } : null,
      last_size_bytes: lastAny ? Number(lastAny.size_bytes) : null,
      pending_delivery: db.prepare("SELECT COUNT(*) AS c FROM db_backups WHERE status='created' AND delivery_status='failed'").get().c,
      database_type: databaseUrl ? 'PostgreSQL' : 'not PostgreSQL',
    };
  }

  function patchRow(id, fields) {
    const allowed = ['finished_at', 'status', 'delivery_status', 'file_name', 'size_bytes', 'duration_ms',
      'delivery_attempts', 'delivered_at', 'discord_message_id', 'error'];
    const keys = Object.keys(fields).filter((k) => allowed.includes(k));
    if (!keys.length) return;
    const sql = `UPDATE db_backups SET ${keys.map((k) => `${k}=?`).join(', ')} WHERE id=?`;
    db.prepare(sql).run(...keys.map((k) => (fields[k] === undefined ? null : fields[k])), id);
  }

  function insertRow(fields) {
    const info = db.prepare(
      `INSERT INTO db_backups (started_at, trigger, status, delivery_status) VALUES (?, ?, ?, ?)`
    ).run(fields.started_at, fields.trigger, fields.status, fields.delivery_status);
    let id = Number(info.lastInsertRowid);
    if (!(id > 0)) {
      // Some drivers do not report the new id; find the row we just made.
      const r = db.prepare('SELECT id FROM db_backups WHERE started_at=? ORDER BY id DESC LIMIT 1').get(fields.started_at);
      id = Number(r && r.id);
    }
    return id;
  }

  function pruneRows() {
    db.prepare('DELETE FROM db_backups WHERE id NOT IN (SELECT id FROM (SELECT id FROM db_backups ORDER BY id DESC LIMIT ?) AS keep)')
      .run(retentionRows);
  }

  function hasRecentRunningRow() {
    const r = db.prepare("SELECT started_at FROM db_backups WHERE status='running' ORDER BY id DESC LIMIT 1").get();
    return Boolean(r && now() - Number(r.started_at) < RUNNING_STALE_MS);
  }

  // -- process helpers -------------------------------------------------------
  function defaultRunProcess(bin, args, options) {
    return new Promise((resolve, reject) => {
      execFile(bin, args, { ...options, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          if (err.code === 'ENOENT') {
            return reject(new Error(`${path.basename(bin)} is not installed on this server (command not found).`));
          }
          // stderr is included so the cause is visible; callers scrub it.
          const detail = String(stderr || '').split('\n').filter(Boolean).slice(0, 3).join(' ').slice(0, 300);
          const e = new Error(`${path.basename(bin)} ${err.killed ? 'timed out' : 'failed'}${detail ? `: ${detail}` : '.'}`);
          return reject(e);
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });
  }

  function minimalEnv(pgEnv) {
    // Only what the tools need. The rest of the process environment (session
    // secrets, tokens) is not passed to child processes.
    return { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C.UTF-8', ...pgEnv };
  }

  function requirePg() {
    if (!databaseUrl) throw new BackupError(503, 'DATABASE_URL is not set. This backup job only supports the PostgreSQL database.');
    return pgEnvFromUrl(databaseUrl);
  }

  const dbSecrets = () => {
    try { return [new URL(databaseUrl).password].filter(Boolean); } catch { return []; }
  };

  async function countPublicTables(pgEnv) {
    const { stdout } = await runProcess(psqlBin, ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c',
      "SELECT count(*) FROM pg_tables WHERE schemaname='public'"], { env: minimalEnv(pgEnv), timeout: LIST_TIMEOUT_MS });
    const n = Number(stdout.trim());
    if (!Number.isInteger(n) || n < 1) throw new Error('Database has no public tables to back up.');
    return n;
  }

  async function dumpTo(filePath, pgEnv) {
    await runProcess(pgDumpBin, ['--format=custom', '--no-owner', '--no-privileges',
      '--lock-wait-timeout=10000', '--file', filePath], { env: minimalEnv(pgEnv), timeout: DUMP_TIMEOUT_MS });
  }

  // The PostgreSQL client tools are missing on some hosts (a Pterodactyl Node
  // egg, for one). Then the dump is made in Node and stored as plain SQL (gzip).
  async function pgToolsAvailable() {
    try { await runProcess(pgDumpBin, ['--version'], { timeout: 10_000 }); return true; }
    catch (e) { if (/not installed on this server/.test(String(e?.message))) return false; throw e; }
  }

  async function nodeDumpTo(filePath) {
    const conn = await openDumpQuery(databaseUrl);
    try { return await nodePgDump({ query: conn.query, filePath }); }
    finally { await conn.close(); }
  }

  async function listArchive(filePath) {
    const { stdout } = await runProcess(pgRestoreBin, ['--list', filePath], { timeout: LIST_TIMEOUT_MS });
    return stdout;
  }

  // -- Discord ---------------------------------------------------------------
  async function discordRequest(method, route, token, body) {
    let res;
    try {
      res = await fetchImpl(`${apiBase}${route}`, {
        method,
        headers: { Authorization: `Bot ${token}`, 'User-Agent': USER_AGENT, ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
        body: body instanceof FormData || !body ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS),
      });
    } catch (err) {
      throw new DiscordError(`Could not reach Discord (${err?.name || 'network error'}).`, { retryable: true });
    }
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    if (res.ok) return json;
    if (res.status === 429) {
      const ra = Number(json?.retry_after ?? res.headers.get('retry-after') ?? 1);
      throw new DiscordError(describeDiscordStatus(429), { retryable: true, retryAfterMs: Math.min(RETRY_AFTER_CAP_MS, Math.max(250, ra * 1000)) });
    }
    if (res.status >= 500) throw new DiscordError(describeDiscordStatus(res.status), { retryable: true });
    throw new DiscordError(describeDiscordStatus(res.status), { retryable: false });
  }

  // Post the embed (and the file, when given) with bounded retries. Each
  // attempt rebuilds the multipart body, so a retry never sends a stale stream.
  async function postToChannel({ token, channelId, embed, filePath, fileName, maxAttempts = 3 }) {
    const backoff = [2000, 6000, 12000];
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const form = new FormData();
        const payload = (embed.components || embed.content) ? { ...embed } : { embeds: [embed] };
        if (filePath) {
          payload.attachments = [{ id: 0, filename: fileName }];
          const bytes = readFileSync(filePath);
          form.append('files[0]', new Blob([bytes], { type: 'application/octet-stream' }), fileName);
        }
        form.append('payload_json', JSON.stringify(payload));
        const msg = await discordRequest('POST', `/channels/${encodeURIComponent(channelId)}/messages`, token, form);
        return { messageId: String(msg?.id || '') };
      } catch (err) {
        lastErr = err;
        if (!(err instanceof DiscordError) || !err.retryable || attempt === maxAttempts) break;
        await sleep(err.retryAfterMs ?? backoff[attempt - 1]);
      }
    }
    throw lastErr;
  }

  function resolveDelivery() {
    const c = readConfig();
    if (!c.channel_valid) throw new BackupError(400, 'Enter a valid Discord Channel ID first.');
    if (!c.token_enc) throw new BackupError(400, 'Save the Discord bot token first.');
    let token;
    try { token = readSecret(c.token_enc, env); } catch {
      throw new BackupError(500, 'The saved Discord token is in an older encrypted form and cannot be read. Paste the token again.');
    }
    return { token, channelId: c.channel_id, frequencyHours: c.frequency_hours };
  }

  // When GUILD (or BACKUP_GUILD_ID) is set, the channel must belong to that server.
  async function assertGuild(token, channelId) {
    const want = String(env.BACKUP_GUILD_ID || env.GUILD || '').trim();
    if (!want) return;
    const ch = await discordRequest('GET', `/channels/${encodeURIComponent(channelId)}`, token);
    if (String(ch?.guild_id || '') !== want) throw new DiscordError('The backup channel is not in the configured Discord server (GUILD).');
  }

  async function testDiscord() {
    const { token, channelId } = resolveDelivery();
    try {
      const me = await discordRequest('GET', `/users/@me`, token);
      const ch = await discordRequest('GET', `/channels/${encodeURIComponent(channelId)}`, token);
      return {
        ok: true,
        bot_username: String(me?.username || 'bot').slice(0, 64),
        channel_name: ch?.name ? `#${String(ch.name).slice(0, 64)}` : 'channel',
        checked_at: now(),
        note: 'Connection and channel access checked. No message was posted. The first backup confirms posting and file permissions.',
      };
    } catch (err) {
      throw new BackupError(502, scrub(err.message, [token]));
    }
  }

  // -- one backup ------------------------------------------------------------
  async function performBackup({ trigger }) {
    const startedAt = now();
    const rowId = insertRow({ started_at: startedAt, trigger, status: 'running', delivery_status: 'not_attempted' });
    let stage = 'dump';
    let partialPath = null;
    let finalPath = null;
    let fileName = null;
    let delivery = null;
    let secrets = dbSecrets();
    let token = null;
    try {
      stage = 'preflight';
      // Missing key, token or channel: fail before any dump is made.
      resolveDelivery();
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      const free = Number(freeBytes(backupDir));
      if (!(free >= minFreeBytes)) {
        throw new Error(`Not enough free disk space for a backup: ${formatSize(free)} free, ${formatSize(minFreeBytes)} needed. No dump was made.`);
      }
      const used = localBytes();
      if (used >= maxLocalBytes) {
        throw new Error(`The local backup folder is full (${formatSize(used)} of ${formatSize(maxLocalBytes)}). Wait for pending uploads or remove old local archives. No dump was made.`);
      }
      stage = 'dump';
      const pgEnv = requirePg();
      secrets = [...secrets, pgEnv.PGPASSWORD].filter(Boolean);
      const useTools = await pgToolsAvailable();
      const ext = useTools ? 'dump' : 'sql.gz';
      let expectedTables = null;
      let nodeStats = null;
      partialPath = path.join(tmpDir, `.partial-${randomBytes(8).toString('hex')}.${ext}`);
      if (useTools) {
        expectedTables = await countPublicTables(pgEnv);
        await dumpTo(partialPath, pgEnv);
      } else {
        log('[db-backup] pg_dump is not installed here; using the built-in Node dump');
        nodeStats = await nodeDumpTo(partialPath);
      }
      // The dump holds every table, including supplier keys and password hashes: owner-only.
      chmodSync(partialPath, 0o600);

      stage = 'validate';
      const size = statSync(partialPath).size;
      if (!(size > 0)) throw new Error('Dump produced an empty file.');
      if (size > maxLocalBytes) throw new Error(`The dump is ${formatSize(size)}, above the local backup limit of ${formatSize(maxLocalBytes)}. It was not kept.`);
      if (useTools) {
        const listing = await listArchive(partialPath);
        const tableEntries = (listing.match(/\bTABLE DATA\s+public\b/g) || []).length;
        if (tableEntries !== expectedTables) {
          throw new Error(`Archive contains ${tableEntries} table data entries but the database has ${expectedTables} public tables.`);
        }
      } else {
        await verifyNodeDump(partialPath, nodeStats);
      }

      stage = 'finalize';
      fileName = `instasmm-${utcFileStamp(startedAt).replace('Z', '')}.${ext}`;
      finalPath = path.join(backupDir, fileName);
      renameSync(partialPath, finalPath);
      chmodSync(finalPath, 0o600);
      partialPath = null;
      const durationMs = now() - startedAt;
      patchRow(rowId, { status: 'created', file_name: fileName, size_bytes: size, duration_ms: durationMs });
      log(`[db-backup] backup #${rowId} (${trigger}) created: ${fileName}, ${formatSize(size)}`);

      // Deliver. A failure here must not erase the created file.
      stage = 'deliver';
      try {
        const cfg = resolveDelivery();
        token = cfg.token;
        patchRow(rowId, { delivery_status: 'uploading', delivery_attempts: 1 });
        const created = now();
        const embed = buildBackupMessage({
          trigger, createdAt: created, sizeBytes: size, fileName, frequencyHours: cfg.frequencyHours,
        });
        if (size > maxUploadBytes) {
          throw new DiscordError(`Backup is ${formatSize(size)}, above the Discord upload limit for this bot. The file is kept locally; it is not delivered.`);
        }
        await assertGuild(cfg.token, cfg.channelId);
        const sent = await postToChannel({ token: cfg.token, channelId: cfg.channelId, embed, filePath: finalPath, fileName });
        delivery = { messageId: sent.messageId };
        unlinkSafe(finalPath);
        patchRow(rowId, {
          status: 'delivered', delivery_status: 'delivered', delivered_at: now(),
          discord_message_id: delivery.messageId || null, finished_at: now(),
          duration_ms: now() - startedAt, error: null,
        });
        log(`[db-backup] backup #${rowId} delivered to Discord (local copy removed)`);
      } catch (err) {
        const msg = scrub(err.message, secrets.concat([token]));
        patchRow(rowId, {
          delivery_status: 'failed',
          finished_at: now(),
          error: `Discord delivery failed: ${msg} The backup file is kept for retry.`,
        });
        log(`[db-backup] backup #${rowId} created but Discord delivery failed: ${msg}`);
      }
      // Recovery notice: if a previous incident was open, tell the channel that
      // backups are working again. Sent only once per recovered incident.
      if (delivery && getSetting('backup_incident_open') === '1') {
        try {
          const { token: rToken, channelId: rChannel } = resolveDelivery();
          const recoveryMsg = {
            title: '✅ InstaSMM database backup recovered',
            description: 'Backups are working again.',
            color: 0x22C55E,
            fields: [
              { name: 'Time', value: `<t:${Math.floor(now() / 1000)}:F>`, inline: false },
              { name: 'Database', value: databaseUrl ? 'PostgreSQL' : 'SQLite', inline: false },
            ],
          };
          await postToChannel({ token: rToken, channelId: rChannel, embed: recoveryMsg, maxAttempts: 1 });
        } catch (err) {
          log(`[db-backup] could not send the recovery notice for #${rowId}: ${scrub(err.message)}`);
        }
        setSetting('backup_incident_open', '0');
        setSetting('backup_last_failure_signature', '');
      }
      pruneRows();
      const finalRow = db.prepare('SELECT * FROM db_backups WHERE id=?').get(rowId);
      return { id: rowId, status: finalRow ? rowToView(finalRow).status : (delivery ? 'delivered' : 'created') };
    } catch (err) {
      const message = scrub(err.message, secrets);
      const stageLabel = stage === 'dump' ? 'Backup creation failed' : (stage === 'validate' ? 'Backup validation failed' : 'Backup failed');
      patchRow(rowId, { status: 'failed', finished_at: now(), duration_ms: now() - startedAt, error: `${stageLabel}: ${message}` });
      log(`[db-backup] backup #${rowId} (${trigger}) failed at ${stage}: ${message}`);
      if (partialPath) unlinkSafe(partialPath);
      await notifyCreationFailure({ rowId, trigger, startedAt, message, secrets });
      pruneRows();
      return { id: rowId, status: 'failed' };
    }
  }

  // Best effort: tell the channel that a backup did not happen. One attempt,
  // no retries, and any failure here is only logged. Repeated alerts for the
  // same unresolved incident are suppressed by a cooldown so the channel is
  // not flooded; a recovery notice is sent once a later backup succeeds.
  async function notifyCreationFailure({ rowId, trigger, startedAt, message, secrets }) {
    try {
      const c = readConfig();
      if (!c.configured) return;
      const { token, channelId } = resolveDelivery();
      const nowTs = now();
      const lastNotice = Number(getSetting('backup_last_failure_notice_at') || 0);
      const lastSig = String(getSetting('backup_last_failure_signature') || '');
      const signature = scrub(message, secrets);
      const incidentOpen = getSetting('backup_incident_open') === '1';
      // Suppress duplicates: same failure while an incident is already open and
      // within the cooldown window.
      if (incidentOpen && lastSig === signature && (nowTs - lastNotice) < failureNoticeCooldownMs) {
        log(`[db-backup] failure notice skipped (cooldown) for #${rowId}`);
        return;
      }
      // Suppress any alert that arrives within the cooldown window, even for a
      // different reason, so one unresolved incident cannot flood the channel.
      if (lastNotice > 0 && (nowTs - lastNotice) < failureNoticeCooldownMs) {
        log(`[db-backup] failure notice skipped (cooldown) for #${rowId}`);
        return;
      }
      const notice = {
        title: '⚠️ InstaSMM database backup failed',
        description: 'Check the backup service logs.',
        color: 0xEF4444,
        fields: [
          { name: 'Time', value: `<t:${Math.floor(Number(startedAt) / 1000)}:F>`, inline: false },
          { name: 'Database', value: databaseUrl ? 'PostgreSQL' : 'SQLite', inline: false },
          { name: 'Reason', value: String(signature).slice(0, 900) || 'Unknown', inline: false },
        ],
      };
      await postToChannel({ token, channelId, embed: notice, maxAttempts: 1 });
      setSetting('backup_last_failure_notice_at', nowTs);
      setSetting('backup_last_failure_signature', signature);
      setSetting('backup_incident_open', '1');
    } catch (err) {
      log(`[db-backup] could not send the failure notice for #${rowId}: ${scrub(err.message, secrets)}`);
    }
  }

  function unlinkSafe(p) {
    try { if (p && existsSync(p)) unlinkSync(p); } catch { /* best effort */ }
  }

  // -- exclusive execution ---------------------------------------------------
  function exclusive(fn) {
    if (inFlight || hasRecentRunningRow()) throw new BackupError(409, 'A backup is already running. Wait for it to finish.');
    const p = (async () => { try { return await fn(); } finally { inFlight = null; } })();
    inFlight = p;
    return p;
  }

  // Manual admin trigger: validates synchronously, runs in the background.
  // Returns { accepted, done }. `done` settles when the run has finished (used
  // by tests; the HTTP route only reports `accepted`).
  function startManual() {
    resolveDelivery(); // throws BackupError for missing or invalid settings
    const done = exclusive(() => performBackup({ trigger: 'manual' }));
    done.catch((err) => log(`[db-backup] manual backup crashed: ${scrub(err.message)}`));
    return { accepted: true, done };
  }

  // Retry the newest kept file whose delivery failed, while attempts remain.
  async function retryPendingDelivery() {
    const row = db.prepare(
      "SELECT * FROM db_backups WHERE status='created' AND delivery_status='failed' AND delivery_attempts < ? ORDER BY id ASC LIMIT 1"
    ).get(maxDeliveryAttempts);
    if (!row) return;
    if (!FILE_RE.test(String(row.file_name || ''))) return;
    const filePath = path.join(backupDir, row.file_name);
    if (!existsSync(filePath)) {
      patchRow(row.id, { delivery_attempts: maxDeliveryAttempts, error: 'Local file was removed before delivery; not delivered.' });
      return;
    }
    const cfg = resolveDelivery();
    const attempts = Number(row.delivery_attempts || 0) + 1;
    patchRow(row.id, { delivery_status: 'uploading', delivery_attempts: attempts });
    const size = Number(row.size_bytes || statSync(filePath).size);
    try {
      if (size > maxUploadBytes) throw new DiscordError(`Backup is ${formatSize(size)}, above the Discord upload limit for this bot.`);
      const embed = buildBackupMessage({
        trigger: row.trigger, createdAt: now(), sizeBytes: size, fileName: row.file_name, frequencyHours: cfg.frequencyHours,
      });
      await assertGuild(cfg.token, cfg.channelId);
      const sent = await postToChannel({ token: cfg.token, channelId: cfg.channelId, embed, filePath, fileName: row.file_name });
      unlinkSafe(filePath);
      patchRow(row.id, { status: 'delivered', delivery_status: 'delivered', delivered_at: now(), discord_message_id: sent.messageId || null, error: null, finished_at: now() });
      log(`[db-backup] backup #${row.id} delivered on retry (attempt ${attempts})`);
    } catch (err) {
      const msg = scrub(err.message, [cfg.token]);
      patchRow(row.id, { delivery_status: 'failed', error: `Discord delivery failed (attempt ${attempts} of ${maxDeliveryAttempts}): ${msg} The backup file is kept for retry.` });
      log(`[db-backup] retry #${row.id} failed: ${msg}`);
    }
  }

  // Local retention: stale tmp files, orphan files and expired failed copies.
  function cleanupLocal() {
    try {
      if (existsSync(tmpDir)) {
        for (const f of readdirSync(tmpDir)) {
          const p = path.join(tmpDir, f);
          if (now() - statSync(p).mtimeMs > TMP_MAX_AGE_MS) unlinkSafe(p);
        }
      }
      if (!existsSync(backupDir)) return;
      for (const f of readdirSync(backupDir)) {
        if (!FILE_RE.test(f)) continue;
        const p = path.join(backupDir, f);
        const row = db.prepare('SELECT * FROM db_backups WHERE file_name=? ORDER BY id DESC LIMIT 1').get(f);
        const age = now() - statSync(p).mtimeMs;
        if (!row) { if (age > TMP_MAX_AGE_MS) unlinkSafe(p); continue; }
        if (row.delivery_status !== 'delivered' && age > keepFailedMs) {
          unlinkSafe(p);
          patchRow(row.id, { error: 'Local copy removed after 72 h without delivery; not delivered.' });
        }
      }
    } catch (err) {
      log(`[db-backup] cleanup skipped: ${scrub(err.message)}`);
    }
  }

  // -- scheduling ------------------------------------------------------------
  const intervalMs = () => readConfig().frequency_hours * 60 * 60 * 1000;

  // Every schedule() bumps the generation. A callback from an older timer is
  // ignored, so at most one live chain can ever run a tick.
  let generation = 0;

  function schedule(delayMs) {
    if (timer) clearTimer(timer);
    const gen = ++generation;
    const d = Math.max(1000, Math.min(delayMs, 2 ** 31 - 1));
    timer = setTimer(() => tick(gen), d);
    if (timer && typeof timer.unref === 'function') timer.unref();
    setSetting('backup_next_run_at', now() + d);
  }

  function nextDelay() {
    const c = readConfig();
    if (!c.enabled || !c.configured || !c.database_is_postgres) return 5 * 60 * 1000;
    const last = Number(getSetting('backup_last_auto_started_at') || 0);
    return Math.max(60 * 1000, last + intervalMs() - now());
  }

  function rescheduleAfterConfigChange() {
    schedule(nextDelay());
  }

  // Shared slot claim across instances. Every instance computes the same slot
  // number for the same interval. The first to change the stored slot runs;
  // the others find it already claimed and skip. One compare-and-set statement.
  function claimAutomaticSlot() {
    const slot = String(Math.floor(now() / intervalMs()));
    db.prepare("INSERT INTO settings (key, value) VALUES ('backup_auto_slot', '') ON CONFLICT (key) DO NOTHING").run();
    const r = db.prepare("UPDATE settings SET value=? WHERE key='backup_auto_slot' AND value<>?").run(slot, slot);
    return Number(r.changes) === 1;
  }

  // One automatic attempt, without timers. Returns 'ran', 'skipped' or 'not-configured'.
  async function runScheduledOnce() {
    const c = readConfig();
    if (!(c.enabled && c.configured && c.database_is_postgres)) return 'not-configured';
    return exclusive(async () => {
      if (!claimAutomaticSlot()) {
        log('[db-backup] automatic run skipped: this interval was already claimed by an earlier run or another instance.');
        return 'skipped';
      }
      setSetting('backup_last_auto_started_at', now());
      await retryPendingDelivery().catch((e) => log(`[db-backup] retry error: ${scrub(e.message)}`));
      await performBackup({ trigger: 'automatic' });
      return 'ran';
    });
  }

  async function tick(gen) {
    if (gen !== generation) return; // stale timer: a newer one replaced it
    timer = null;
    try {
      await runScheduledOnce();
    } catch (err) {
      log(`[db-backup] scheduled run skipped: ${scrub(err.message)}`);
    } finally {
      cleanupLocal();
      schedule(nextDelay());
    }
  }

  // Exactly one scheduler per service instance. Starting it again is a no-op.
  function start({ initialDelayMs = 2 * 60 * 60 * 1000 } = {}) {
    if (started) return false;
    started = true;
    try { ensureDirs(); } catch (err) { log(`[db-backup] cannot create backup folder: ${scrub(err.message)}`); }
    recoverOnStartup();
    schedule(initialDelayMs);
    return true;
  }

  function stop() {
    if (timer) clearTimer(timer);
    timer = null;
    generation++;
    started = false;
  }

  // After a restart nothing from the previous process is still running.
  function recoverOnStartup() {
    const stale = db.prepare("SELECT id FROM db_backups WHERE status='running'").all();
    for (const r of stale) {
      patchRow(r.id, { status: 'interrupted', finished_at: now(), error: 'Server restarted before this backup finished.' });
    }
    db.prepare("UPDATE db_backups SET delivery_status='failed', error='Interrupted during upload; the file is kept for retry.' WHERE status='created' AND delivery_status='uploading'").run();
    if (existsSync(tmpDir)) {
      for (const f of readdirSync(tmpDir)) unlinkSafe(path.join(tmpDir, f));
    }
    if (stale.length) log(`[db-backup] marked ${stale.length} interrupted backup(s) after restart`);
  }

  // Total bytes in the backup folder and its temporary folder.
  function localBytes() {
    let total = 0;
    for (const dir of [backupDir, tmpDir]) {
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir)) {
        try {
          const st = statSync(path.join(dir, f));
          if (st.isFile()) total += st.size;
        } catch { /* file vanished between list and stat */ }
      }
    }
    return total;
  }

  function ensureDirs() {
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    mkdirSync(tmpDir, { recursive: true });
  }

  return {
    readConfig, maskedConfig, saveConfig, status, history, runScheduledOnce,
    startManual, runNow: () => exclusive(() => performBackup({ trigger: 'manual' })),
    testDiscord, start, stop, recoverOnStartup, cleanupLocal, retryPendingDelivery,
    ensureDirs,
    _state: () => ({ started, hasTimer: Boolean(timer), inFlight: Boolean(inFlight) }),
  };
}
