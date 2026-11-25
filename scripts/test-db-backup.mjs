// End-to-end tests for the hourly PostgreSQL → Discord backup
// (server/lib/dbBackup.js).
//
//   - PostgreSQL: a REAL server (TEST_PG_URL, default postgres://postgres@127.0.0.1:54329/postgres).
//     A disposable database is created, loaded from schema.pg.sql, dumped with
//     the real pg_dump, validated with the real pg_restore, and restored into
//     another disposable database to prove the archive is usable.
//   - Discord: a LOCAL MOCK of the Discord HTTP API (no network). Every request
//     is recorded so the tests can check what would have been sent. This does
//     NOT prove delivery to a real Discord channel; that needs a real bot token
//     and channel (see the report).
//
// Exit codes: 0 all passed, 1 a check failed, 3 blocked (no PostgreSQL reachable).
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createDbBackupService, BackupError, pgEnvFromUrl, scrub, buildBackupEmbed, formatSize } from '../server/lib/dbBackup.js';
import { decryptSecret } from '../server/lib/secretBox.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_PG = process.env.TEST_PG_URL || 'postgres://postgres@127.0.0.1:54329/postgres';
const PG_PASSWORD = 'pg-password-do-not-leak-7731';
// Fake fixture. Deliberately not in Discord's token shape, so secret scanners do not flag it.
const BOT_TOKEN = 'FAKE-TEST-FIXTURE-TOKEN-do-not-leak-0987654321';
const KEY = 'backup-test-key-0123456789abcdefghijk';
const CHANNEL = '123456789012345678';
const ENV = { BACKUP_ENCRYPTION_KEY: KEY };

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}${detail ? ' ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' ' + detail : ''}`); }
};
const sleepNoop = async () => {};

// ---------------------------------------------------------------------------
// PostgreSQL helpers (psql / createdb / pg_restore binaries; no npm packages)
// ---------------------------------------------------------------------------
function withDb(url, dbname) {
  const u = new URL(url);
  u.pathname = `/${dbname}`;
  return u.toString();
}
function psqlAdmin(sql) {
  return execFileSync('psql', [TEST_PG_URL_ADMIN(), '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', sql], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function TEST_PG_URL_ADMIN() { return withDb(TEST_PG, 'postgres'); }
function psqlOn(url, sql) {
  return execFileSync('psql', [url, '-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', sql], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function dropDb(name) {
  try { psqlAdmin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); } catch { /* ignore */ }
}

// Probe PostgreSQL. If it is unreachable the whole suite is BLOCKED, not failed.
try {
  psqlOn(TEST_PG, 'SELECT 1');
} catch (err) {
  console.log(`BLOCKED: PostgreSQL is not reachable at the TEST_PG_URL address. Start a server or set TEST_PG_URL.\n${String(err.stderr || err.message).slice(0, 300)}`);
  process.exit(3);
}

const suffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const SRC = `instasmm_bk_src_${suffix}`;
const RESTORED = `instasmm_bk_restored_${suffix}`;
const srcUrl = withDb(TEST_PG, SRC);
// The test server uses trust auth, so the password is accepted but not checked.
// It is still passed through the same code path that production uses.
const pgUrlWithPassword = (() => { const u = new URL(srcUrl); u.password = PG_PASSWORD; return u.toString(); })();
const cleanups = [SRC, RESTORED];

// Source database: real schema plus some rows, so restore can be compared.
psqlAdmin(`CREATE DATABASE "${SRC}"`);
execFileSync('psql', [srcUrl, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', path.join(ROOT, 'server', 'schema.pg.sql')], { stdio: ['ignore', 'ignore', 'pipe'] });
psqlOn(srcUrl, "INSERT INTO settings (key, value) VALUES ('exchange_rate','100'),('deposit_timeout_hours','24'),('support_email','ops@example.test')");
psqlOn(srcUrl, "INSERT INTO settings (key, value) VALUES ('demo_auto_confirm','0')");

const SETTINGS_FINGERPRINT = `SELECT count(*) || ':' || md5(string_agg(key || '=' || value, ',' ORDER BY key)) FROM settings`;
const sourceFingerprint = psqlOn(srcUrl, SETTINGS_FINGERPRINT);

// ---------------------------------------------------------------------------
// Mock Discord API
// ---------------------------------------------------------------------------
const mock = {
  requests: [],
  messagePlan: [],           // queued responses for POST /channels/:id/messages
  userStatus: 200,
  channelStatus: 200,
  userName: 'instasmm-bot',
};
const jsonRes = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const buf = Buffer.concat(chunks);
  const rec = { method: req.method, url: req.url, auth: req.headers.authorization || '', ua: req.headers['user-agent'] || '' };
  mock.requests.push(rec);
  if (req.method === 'GET' && req.url === '/api/v10/users/@me') {
    return mock.userStatus === 200 ? jsonRes(res, 200, { username: mock.userName }) : jsonRes(res, mock.userStatus, { message: '401: Unauthorized' });
  }
  if (req.method === 'GET' && req.url.startsWith('/api/v10/channels/')) {
    return mock.channelStatus === 200 ? jsonRes(res, 200, { name: 'backups' }) : jsonRes(res, mock.channelStatus, { message: 'Missing Access' });
  }
  if (req.method === 'POST' && /^\/api\/v10\/channels\/\d+\/messages$/.test(req.url)) {
    const step = mock.messagePlan.shift() || { status: 200 };
    const fd = await new Request('http://mock.local/', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body: buf }).formData();
    rec.payload = JSON.parse(fd.get('payload_json'));
    const file = fd.get('files[0]');
    rec.file = file ? Buffer.from(await file.arrayBuffer()) : null;
    rec.fileName = file ? file.name : null;
    if (step.status === 200) return jsonRes(res, 200, { id: String(900000000000000000 + mock.requests.length) });
    if (step.status === 429) return jsonRes(res, 429, { retry_after: step.retryAfter ?? 0.01, message: 'rate limited' });
    return jsonRes(res, step.status, { message: 'mock error' });
  }
  return jsonRes(res, 404, { message: 'not found' });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const apiBase = `http://127.0.0.1:${server.address().port}/api/v10`;
const posts = () => mock.requests.filter((r) => r.method === 'POST' && r.url.includes('/messages'));
const resetMock = () => { mock.requests.length = 0; mock.messagePlan.length = 0; mock.userStatus = 200; mock.channelStatus = 200; };

// ---------------------------------------------------------------------------
// Service factory: real SQLite metadata DB (schema.sql), real PostgreSQL source.
// ---------------------------------------------------------------------------
const logs = [];
const log = (m) => logs.push(String(m));
const tmp = mkdtempSync(path.join(tmpdir(), 'instasmm-bk-'));
const backupDir = path.join(tmp, 'backups');
const metaDb = new DatabaseSync(':memory:');
metaDb.exec(readFileSync(path.join(ROOT, 'server', 'schema.sql'), 'utf8'));
const dbWrap = { prepare: (sql) => metaDb.prepare(sql) };

function makeService(over = {}) {
  return createDbBackupService({
    db: dbWrap,
    databaseUrl: pgUrlWithPassword,
    backupDir,
    apiBase,
    env: ENV,
    log,
    sleep: sleepNoop,
    timezone: 'Asia/Kolkata',
    maxDeliveryAttempts: 3,
    keepFailedMs: 1000,
    retentionRows: 500,
    // Test defaults: disk checks pass unless a test overrides them.
    minFreeBytes: 1,
    maxLocalBytes: 10 * 1024 ** 3,
    ...over,
  });
}

const svc = makeService();
// Configure through the same API the admin route uses.
svc.saveConfig({ channel_id: CHANNEL, token: BOT_TOKEN, frequency_hours: 1, enabled: true });

const settingRaw = (k) => metaDb.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value;
const allSecretSurfaces = () => JSON.stringify({
  status: svc.status(), config: svc.maskedConfig(), history: svc.history(100),
  rows: metaDb.prepare('SELECT * FROM db_backups').all(),
  settings: metaDb.prepare('SELECT key, value FROM settings').all().filter((r) => r.key !== 'backup_token_enc'),
});
const settledRow = (svc) => { const r = svc.history(1)[0]; return Boolean(r) && r.status !== 'running' && r.delivery_status !== 'uploading'; };
const waitFor = async (fn, ms = 60000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
};

console.log('\nconfiguration and secret handling');
{
  let err = null;
  try { svc.saveConfig({ channel_id: 'abc' }); } catch (e) { err = e; }
  check('invalid Channel ID is rejected (400)', err instanceof BackupError && err.status === 400);
  err = null;
  try { svc.saveConfig({ frequency_hours: 5 }); } catch (e) { err = e; }
  check('frequency outside 1/2/3/6/12/24 is rejected', err instanceof BackupError && err.status === 400);
  err = null;
  try { svc.saveConfig({ token: 'short' }); } catch (e) { err = e; }
  check('malformed token is rejected', err instanceof BackupError && err.status === 400);

  const raw = settingRaw('backup_token_enc');
  check('token is stored encrypted, not in plaintext', typeof raw === 'string' && raw.startsWith('enc:v1:') && !raw.includes(BOT_TOKEN));
  check('stored token decrypts with the key to the original', decryptSecret(raw, ENV) === BOT_TOKEN);
  const masked = svc.maskedConfig();
  check('masked config reports token saved, without the value', masked.token_saved === true && !JSON.stringify(masked).includes(BOT_TOKEN));

  svc.saveConfig({ frequency_hours: 2 });
  check('blank token keeps the saved token', decryptSecret(settingRaw('backup_token_enc'), ENV) === BOT_TOKEN);
  svc.saveConfig({ token: '   ', frequency_hours: 1 });
  check('whitespace-only token does not overwrite the saved token', decryptSecret(settingRaw('backup_token_enc'), ENV) === BOT_TOKEN);

  const noKey = makeService({ env: {} });
  let noKeyErr = null;
  try { noKey.saveConfig({ token: BOT_TOKEN }); } catch (e) { noKeyErr = e; }
  check('saving a token without BACKUP_ENCRYPTION_KEY is refused (503)', noKeyErr instanceof BackupError && noKeyErr.status === 503);
  check('the refused token is not stored anywhere', !JSON.stringify(allSecretSurfaces()).includes(BOT_TOKEN));
  check('without the key the service reports not configured', noKey.maskedConfig().configured === false);
}

console.log('\nmanual backup against real PostgreSQL');
resetMock();
{
  const before = svc.history(100).length;
  const accepted = svc.startManual();
  check('manual start is accepted and returns immediately', accepted.accepted === true);
  let secondErr = null;
  try { svc.startManual(); } catch (e) { secondErr = e; }
  check('a second manual start while one runs is refused (409)', secondErr instanceof BackupError && secondErr.status === 409);
  await accepted.done;
  const done = await waitFor(() => settledRow(svc));
  check('manual backup finishes', done);
  const row = svc.history(1)[0];
  check('history row records a delivered backup', row.status === 'delivered' && row.delivery_status === 'delivered', `(status=${row.status}, delivery=${row.delivery_status})`);
  check('history row has a dump file name and positive size', /^instasmm-db-.+-manual\.dump$/.test(row.file_name || '') && row.size_bytes > 0, `(${row.file_name}, ${row.size_bytes} bytes)`);
  check('history row records duration and delivery time', row.duration_ms >= 0 && row.delivered_at > 0);
  check('exactly one message was posted to Discord', posts().length === 1, `(posts=${posts().length})`);
  check('history grew by one row', svc.history(100).length === before + 1);

  const p = posts()[0];
  check('message goes to the configured channel', p.url === `/api/v10/channels/${CHANNEL}/messages`);
  check('bot token is sent only in the Authorization header', p.auth === `Bot ${BOT_TOKEN}`);
  check('request sends a Discord-compliant User-Agent', /^DiscordBot \(/.test(p.ua));
  const embed = p.payload.embeds[0];
  check('embed title matches the InstaSMM backup title', embed.title === '🗄️ InstaSMM · Database Backup');
  check('embed footer matches the requested wording', embed.footer.text === 'PostgreSQL archive · Hourly protection · InstaSMM');
  const fieldMap = Object.fromEntries(embed.fields.map((f) => [f.name, f.value]));
  check('embed status is Complete', fieldMap.Status === '✅ Complete');
  check('embed trigger says Manual', /Manual/.test(fieldMap.Trigger || ''));
  check('embed size is formatted from the real file size', fieldMap.Size === formatSize(row.size_bytes), `(${fieldMap.Size})`);
  check('embed filename matches the attachment', fieldMap.Filename === `\`${row.file_name}\``);
  check('embed reports the database type', /PostgreSQL/.test(fieldMap.Database || ''));
  check('embed has a Duration field', /s$/.test(fieldMap.Duration || ''));
  check('embed timestamp is a valid ISO time', !Number.isNaN(Date.parse(embed.timestamp)));

  check('attachment name matches the stored file', p.fileName === row.file_name);
  check('attachment is a PostgreSQL custom-format archive (PGDMP header)', p.file && p.file.subarray(0, 5).toString('latin1') === 'PGDMP');
  check('attachment size equals the recorded size', p.file && p.file.length === row.size_bytes, `(${p.file && p.file.length})`);
  check('local copy is removed after confirmed delivery', !existsSync(path.join(backupDir, row.file_name)));

  // Restore the attached bytes into a fresh database.
  mkdirSync(tmp, { recursive: true });
  const archivePath = path.join(tmp, 'attached.dump');
  writeFileSync(archivePath, p.file);
  const restoredUrl = withDb(TEST_PG, RESTORED);
  psqlAdmin(`CREATE DATABASE "${RESTORED}"`);
  let restoreOk = true, restoreErr = '';
  try {
    execFileSync('pg_restore', ['--no-owner', '--no-privileges', '-d', restoredUrl, archivePath], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { restoreOk = false; restoreErr = String(e.stderr || e.message).slice(0, 200); }
  check('pg_restore restores the attached archive without error', restoreOk, restoreErr);
  check('restored settings match the source (count and checksum)', restoreOk && psqlOn(restoredUrl, SETTINGS_FINGERPRINT) === sourceFingerprint);
  check('restored database has the same public table count as the source', restoreOk && psqlOn(restoredUrl, "SELECT count(*) FROM pg_tables WHERE schemaname='public'") === psqlOn(srcUrl, "SELECT count(*) FROM pg_tables WHERE schemaname='public'"));
}

console.log('\nno secret in any surface');
{
  const surfaces = allSecretSurfaces() + logs.join('\n') + JSON.stringify(mock.requests.map((r) => ({ url: r.url, payload: r.payload })));
  check('bot token does not appear in API data, DB rows, logs or the mock payloads', !surfaces.includes(BOT_TOKEN));
  check('database password does not appear anywhere', !surfaces.includes(PG_PASSWORD));
  check('no connection string appears in logs or API data', !/postgres(ql)?:\/\/[^\s"]*@/.test(surfaces));
  check('the bot Authorization header never appears in logs', !logs.join('\n').includes('Bot '));
}

console.log('\nDiscord delivery failures are kept and reported correctly');
{
  resetMock();
  mock.messagePlan = [{ status: 500 }, { status: 500 }, { status: 500 }];
  const before = svc.history(100).length;
  await svc.startManual().done;
  const done = await waitFor(() => settledRow(svc));
  check('failed-delivery run finishes', done);
  const row = svc.history(1)[0];
  check('creation succeeded: status is "created", not "delivered"', row.status === 'created', `(status=${row.status})`);
  check('delivery is recorded as failed', row.delivery_status === 'failed');
  check('Discord was tried three times (bounded retries)', posts().length === 3, `(posts=${posts().length})`);
  check('error says delivery failed and the backup was created', /Discord delivery failed/.test(row.error || ''));
  check('local file is kept for retry', existsSync(path.join(backupDir, row.file_name)));
  const storedMsgId = metaDb.prepare('SELECT discord_message_id AS m FROM db_backups WHERE id=?').get(row.id).m;
  check('failed attempts store no Discord message id (nothing visible was posted)', storedMsgId === null);
  check('one history row added for the failed delivery', svc.history(100).length === before + 1);
  check('pending-delivery count reflects the kept file', svc.status().pending_delivery === 1);

  // Next scheduled retry succeeds.
  resetMock();
  const retried = await svc.retryPendingDelivery();
  const after = svc.history(1)[0];
  check('retry on a later tick delivers the kept file', after.status === 'delivered' && after.delivery_status === 'delivered', `(status=${after.status})`);
  check('retry attempt is counted', after.delivery_attempts >= 2, `(attempts=${after.delivery_attempts})`);
  check('kept file is removed once delivered on retry', !existsSync(path.join(backupDir, row.file_name)));
  check('retry returned without throwing', retried === undefined);
}

console.log('\nDiscord rate limit and permission handling');
{
  resetMock();
  mock.messagePlan = [{ status: 429, retryAfter: 0.01 }, { status: 200 }];
  await svc.startManual().done;
  await waitFor(() => settledRow(svc));
  check('HTTP 429 is retried and succeeds', svc.history(1)[0].status === 'delivered' && posts().length === 2, `(posts=${posts().length})`);

  resetMock();
  mock.messagePlan = [{ status: 401 }];
  await svc.startManual().done;
  await waitFor(() => settledRow(svc));
  const r401 = svc.history(1)[0];
  check('HTTP 401 is not retried (one request)', posts().length === 1, `(posts=${posts().length})`);
  check('HTTP 401 is reported as a rejected token', /rejected the bot token/.test(r401.error || ''));
  check('HTTP 401 error does not repeat the token', !String(r401.error).includes(BOT_TOKEN));
}

console.log('\nconnection test (no message posted)');
{
  resetMock();
  const ok = await svc.testDiscord();
  check('connection test reports the bot name', ok.ok === true && ok.bot_username === 'instasmm-bot');
  check('connection test reports the channel name', ok.channel_name === '#backups');
  check('connection test posts no message', posts().length === 0);
  check('connection test sends the bot token only in Authorization', mock.requests.every((r) => !r.url.includes(BOT_TOKEN)));

  mock.channelStatus = 403;
  let e403 = null;
  try { await svc.testDiscord(); } catch (e) { e403 = e; }
  check('missing channel permission is reported (502)', e403 instanceof BackupError && e403.status === 502);
  check('permission error explains what to change', e403 && /Send Messages/.test(e403.message));
  check('permission error does not contain the token', e403 && !e403.message.includes(BOT_TOKEN));
  mock.channelStatus = 200;
}

console.log('\ncreation failures are recorded and do not lose state');
{
  resetMock();
  const badUrl = new URL(srcUrl); badUrl.port = '59999'; badUrl.password = PG_PASSWORD;
  const dumpsBefore = existsSync(backupDir) ? readdirSync(backupDir).filter((f) => f.endsWith('.dump')).length : 0;
  const broken = makeService({ databaseUrl: badUrl.toString() });
  await broken.startManual().done;
  await waitFor(() => settledRow(broken));
  const row = broken.history(1)[0];
  check('unreachable database → status failed', row.status === 'failed', `(status=${row.status})`);
  check('creation failure is labelled as creation failure', /Backup creation failed/.test(row.error || ''));
  const dumpsAfter = readdirSync(backupDir).filter((f) => f.endsWith('.dump')).length;
  check('a failed dump leaves no archive file behind', dumpsAfter === dumpsBefore, `(${dumpsBefore} → ${dumpsAfter})`);
  check('failure is recorded with delivery not attempted or failed, never delivered', row.delivery_status !== 'delivered');
  check('error text does not contain the database password', !String(row.error).includes(PG_PASSWORD));
  check('failure notice sent to Discord has no password', posts().every((p) => !JSON.stringify(p.payload).includes(PG_PASSWORD)));
  check('a single failure notice (no retry loop)', posts().length <= 1, `(posts=${posts().length})`);

  const noTool = makeService({ pgDumpBin: '/nonexistent-dir/pg_dump' });
  const toolRun = noTool.startManual();
  await toolRun.done;
  const toolRow = noTool.history(1)[0];
  check('missing pg_dump binary is reported clearly (not a generic failure)', toolRow.status === 'failed' && /pg_dump is not installed on this server/.test(toolRow.error || ''), `(${toolRow.error})`);

  const noUrl = makeService({ databaseUrl: '' });
  let noUrlErr = null;
  let noUrlRun = null;
  try { noUrl.saveConfig({ channel_id: CHANNEL }); noUrlRun = noUrl.startManual(); } catch (e) { noUrlErr = e; }
  if (noUrlRun) await noUrlRun.done;
  await waitFor(() => settledRow(noUrl));
  check('no DATABASE_URL → backup refused with a clear message', noUrl.history(1)[0]?.status === 'failed' && /DATABASE_URL is not set/.test(noUrl.history(1)[0]?.error || ''));
}

console.log('\nfile size limit and temporary files');
{
  resetMock();
  const small = makeService({ maxUploadBytes: 100 });
  await small.startManual().done;
  await waitFor(() => settledRow(small));
  const row = small.history(1)[0];
  check('file above the Discord limit is not uploaded', posts().length === 0);
  check('file above the limit is reported as created, not delivered', row.status === 'created' && row.delivery_status === 'failed' && /upload limit/.test(row.error || ''));
  check('file above the limit is kept locally for later', existsSync(path.join(backupDir, row.file_name)));
  rmSync(path.join(backupDir, row.file_name), { force: true });
  check('no temporary partial files remain after a run', readdirSync(path.join(backupDir, 'tmp')).filter((f) => f.startsWith('.partial')).length === 0);
}

console.log('\nscheduler: one timer, hourly, restart-safe');
{
  const timers = [];
  const fakeSetTimer = (fn, ms) => { const t = { ms, unref() {} }; t.fn = () => { t.fired = true; return fn(); }; timers.push(t); return t; };
  const fakeClear = (t) => { if (t) t.cleared = true; };
  const sched = makeService({ setTimer: fakeSetTimer, clearTimer: fakeClear });
  const started1 = sched.start({ initialDelayMs: 120000 });
  const started2 = sched.start({ initialDelayMs: 120000 });
  check('scheduler starts once', started1 === true && started2 === false);
  const live = timers.filter((t) => !t.cleared && !t.fired);
  check('exactly one live timer after two starts', live.length === 1, `(live=${live.length})`);
  check('first run is delayed by the initial delay (2 minutes)', live[0]?.ms === 120000);

  // A stale callback from the replaced timer must be ignored.
  const stale = live[0];
  sched.saveConfig({ enabled: false });
  const staleBefore = timers.filter((t) => !t.cleared && !t.fired).length;
  await stale.fn();
  check('a stale timer callback is ignored (no extra timer)', timers.filter((t) => !t.cleared && !t.fired).length === staleBefore && staleBefore === 1);

  // Disabled: the tick does nothing but reschedules a recheck.
  resetMock();
  const beforeRows = sched.history(100).length;
  const tick1 = timers.filter((t) => !t.cleared && !t.fired)[0].fn;
  await tick1();
  check('disabled scheduler creates no backup', sched.history(100).length === beforeRows && posts().length === 0);
  const afterTick = timers.filter((t) => !t.cleared && !t.fired);
  check('disabled scheduler keeps exactly one timer (5-minute recheck)', afterTick.length === 1 && afterTick[0].ms === 5 * 60 * 1000);

  // Enabled and configured: the tick creates an automatic backup, next run in one hour.
  sched.saveConfig({ enabled: true, frequency_hours: 1 });
  resetMock();
  const timersNow = timers.filter((t) => !t.cleared && !t.fired);
  const tick2 = timersNow[timersNow.length - 1].fn;
  await tick2();
  const autoRow = sched.history(1)[0];
  check('scheduled tick creates an automatic backup', autoRow.trigger === 'automatic' && autoRow.status === 'delivered', `(trigger=${autoRow.trigger}, status=${autoRow.status})`);
  const liveAfter = timers.filter((t) => !t.cleared && !t.fired);
  check('after a run exactly one timer remains', liveAfter.length === 1);
  check('next run is about one hour later (hourly default)', liveAfter[0] && Math.abs(liveAfter[0].ms - 3600000) < 5000, `(ms=${liveAfter[0]?.ms})`);

  // Changing the frequency reschedules, still one timer.
  sched.saveConfig({ frequency_hours: 3 });
  const liveFreq = timers.filter((t) => !t.cleared && !t.fired);
  check('changing frequency keeps exactly one timer', liveFreq.length === 1);
  check('new frequency (3 h) is applied to the next run', liveFreq[0] && Math.abs(liveFreq[0].ms - 3 * 3600000) < 5000, `(ms=${liveFreq[0]?.ms})`);
  sched.stop();
  check('stop() clears the timer', timers.filter((t) => !t.cleared && !t.fired).length === 0);
}

console.log('\nscheduler does not overlap a manual run');
{
  const timers = [];
  const sched = makeService({ setTimer: (fn, ms) => { const t = { fn, ms, unref() {} }; timers.push(t); return t; }, clearTimer: () => {} });
  sched.saveConfig({ enabled: true, frequency_hours: 1 });
  sched.start({ initialDelayMs: 1000 });
  resetMock();
  const rowsBefore = sched.history(100).length;
  const manualRun = sched.startManual();
  const tick = timers[timers.length - 1].fn;
  await tick();
  await manualRun.done;
  check('automatic tick during a manual run is skipped (only the manual row is added)', sched.history(100).length === rowsBefore + 1, `(rows=${sched.history(100).length - rowsBefore})`);
  sched.stop();
}

console.log('\nrestart recovery');
{
  const stamp = Date.now() - 10_000;
  metaDb.prepare("INSERT INTO db_backups (started_at, trigger, status, delivery_status, file_name, size_bytes) VALUES (?, 'automatic', 'running', 'not_attempted', NULL, NULL)").run(stamp);
  metaDb.prepare("INSERT INTO db_backups (started_at, trigger, status, delivery_status, file_name, size_bytes, delivery_attempts) VALUES (?, 'manual', 'created', 'uploading', 'instasmm-db-x-manual.dump', 10, 1)").run(stamp);
  const restarted = makeService();
  restarted.start({ initialDelayMs: 1000000 });
  const rows = metaDb.prepare('SELECT status, delivery_status, error FROM db_backups ORDER BY id DESC LIMIT 2').all();
  check('a backup left "running" by a crash is marked interrupted on start', rows[1].status === 'interrupted' && /restarted/.test(rows[1].error || ''));
  check('an upload interrupted by a crash is marked failed (file kept for retry)', rows[0].delivery_status === 'failed');
  restarted.stop();
}

console.log('\nretention');
{
  const small = makeService({ retentionRows: 5 });
  resetMock();
  await small.startManual().done;
  await waitFor(() => settledRow(small));
  for (let i = 0; i < 12; i++) metaDb.prepare("INSERT INTO db_backups (started_at, trigger, status, delivery_status) VALUES (?, 'manual', 'failed', 'not_attempted')").run(Date.now());
  await small.startManual().done;
  await waitFor(() => settledRow(small));
  const count = metaDb.prepare('SELECT COUNT(*) AS c FROM db_backups').get().c;
  check('history is pruned to the retention limit', count <= 5, `(rows=${count})`);
}

console.log('\nevent embed builder');
{
  const e = buildBackupEmbed({ status: 'delivered', trigger: 'automatic', createdAt: Date.UTC(2026, 10, 7, 14, 39), sizeBytes: 167772, fileName: 'x.dump', durationMs: 4200, frequencyHours: 1 }, { timezone: 'Asia/Kolkata' });
  const f = Object.fromEntries(e.fields.map((x) => [x.name, x.value]));
  check('automatic trigger reads "Automatic · Every hour"', f.Trigger === 'Automatic · Every hour');
  check('time is formatted in the configured timezone and dynamic', /November 7, 2026/.test(f.Created) && /8:09 PM/.test(f.Created), `(${f.Created})`);
  check('size is 0.16 MB for 167772 bytes', f.Size === '0.16 MB', `(${f.Size})`);
  const e2 = buildBackupEmbed({ status: 'failed', trigger: 'automatic', createdAt: Date.now(), sizeBytes: null, fileName: null, durationMs: 10, frequencyHours: 6, errorText: 'boom' }, {});
  check('failure embed says Backup failed and has no size or filename', e2.fields.some((x) => x.value === '❌ Backup failed') && !e2.fields.some((x) => x.name === 'Size'));
  check('failure embed trigger reads every 6 hours', e2.fields.find((x) => x.name === 'Trigger').value === 'Automatic · Every 6 hours');
}

console.log('\nscrub and env parsing');
{
  check('scrub removes the token', !scrub(`token ${BOT_TOKEN} here`, [BOT_TOKEN]).includes(BOT_TOKEN));
  check('scrub removes connection strings', !scrub('failed postgres://u:p@h/db').includes('postgres://'));
  check('scrub removes Bot authorization text', !scrub('Authorization: Bot abcdefghijklmnop').includes('abcdefghijklmnop'));
  const e = pgEnvFromUrl('postgres://user%40x:p%23w@db.example.test:6543/app?sslmode=require&channel_binding=require');
  check('pgEnvFromUrl decodes user and password', e.PGUSER === 'user@x' && e.PGPASSWORD === 'p#w');
  check('pgEnvFromUrl keeps host, port, database and sslmode', e.PGHOST === 'db.example.test' && e.PGPORT === '6543' && e.PGDATABASE === 'app' && e.PGSSLMODE === 'require');
  check('pgEnvFromUrl passes channel binding when present', e.PGCHANNELBINDING === 'require');
  let badErr = null;
  try { pgEnvFromUrl('mysql://x'); } catch (x) { badErr = x; }
  check('a non-PostgreSQL URL is refused', badErr instanceof BackupError);
}

// ---------------------------------------------------------------------------
// Preflight, disk limits and shared scheduling across instances
// ---------------------------------------------------------------------------
console.log('\npreflight, disk limits and shared scheduling');
{
  const countDumps = () => readdirSync(backupDir).filter((f) => f.endsWith('.dump')).length;
  const autoRows = () => metaDb.prepare("SELECT COUNT(*) AS c FROM db_backups WHERE trigger='automatic'").get().c;

  // Missing BACKUP_ENCRYPTION_KEY: nothing runs and no dump is made.
  // Automatic: the scheduler does not run and logs why. Manual: refused with 503.
  const dumpsBeforeKey = countDumps();
  const rowsBeforeKey = metaDb.prepare('SELECT COUNT(*) AS c FROM db_backups').get().c;
  const keyless = makeService({ env: {} });
  const keyOutcome = await keyless.runScheduledOnce();
  check('automatic run without the server key does not run', keyOutcome === 'not-configured', `(${keyOutcome})`);
  check('automatic run without the server key logs the reason', logs.some((m) => /BACKUP_ENCRYPTION_KEY is missing/.test(m)));
  let keyManualErr = null;
  try { keyless.startManual(); } catch (e) { keyManualErr = e; }
  check('manual run without the server key is refused with 503', keyManualErr instanceof BackupError && keyManualErr.status === 503, `(${keyManualErr && keyManualErr.message})`);
  check('no history row and no archive when the server key is missing', metaDb.prepare('SELECT COUNT(*) AS c FROM db_backups').get().c === rowsBeforeKey && countDumps() === dumpsBeforeKey);

  // Low free disk: refuse before dumping.
  const dumpsBeforeDisk = countDumps();
  const tight = makeService({ freeBytes: () => 1024, minFreeBytes: 4096 });
  await tight.startManual().done;
  const tightRow = tight.history(1)[0];
  check('low free disk fails the run with a clear message', tightRow.status === 'failed' && /free disk space/.test(tightRow.error || ''), `(${tightRow.error})`);
  check('no archive is written when free disk is low', countDumps() === dumpsBeforeDisk);

  // Local folder already over its cap: refuse before dumping.
  const filler = path.join(backupDir, 'filler-for-cap-test.bin');
  writeFileSync(filler, 'x'.repeat(100));
  const dumpsBeforeCap = countDumps();
  const capped = makeService({ maxLocalBytes: 50 });
  await capped.startManual().done;
  const cappedRow = capped.history(1)[0];
  check('a full local backup folder stops the run before any dump', cappedRow.status === 'failed' && /local backup folder is full/.test(cappedRow.error || ''), `(${cappedRow.error})`);
  check('no archive is written when the local folder is full', countDumps() === dumpsBeforeCap);
  rmSync(filler, { force: true });

  // Two instances sharing one database, same interval, different timer phases.
  const T0 = Date.UTC(2031, 0, 1, 10, 0, 0);
  const instA = makeService({ now: () => T0 });
  const instB = makeService({ now: () => T0 + 25 * 60 * 1000 });
  const autoBefore = autoRows();
  const settled = await Promise.allSettled([instA.runScheduledOnce(), instB.runScheduledOnce()]);
  const ranCount = settled.filter((r) => r.status === 'fulfilled' && r.value === 'ran').length;
  check('two instances in the same interval create exactly one automatic backup', ranCount === 1 && autoRows() === autoBefore + 1, `(ran=${ranCount}, rows +${autoRows() - autoBefore})`);
  const repeat = await instB.runScheduledOnce();
  check('a later attempt in the same interval is skipped', repeat === 'skipped', `(${repeat})`);
  check('the claim is recorded in the shared settings', settingRaw('backup_auto_slot') === String(Math.floor(T0 / (60 * 60 * 1000))));
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------
server.close();
for (const name of cleanups) dropDb(name);
rmSync(tmp, { recursive: true, force: true });

console.log(`\ndb backup: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
