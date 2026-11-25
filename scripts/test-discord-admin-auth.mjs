// Admin authorization and log-event tests using the REAL session and middleware code.
// Express route HTTP tests are BLOCKED here (express not installed), so this file tests the
// gate the routes use (requireAdmin) and checks route wiring in source.
// Run: node --import ./scripts/support/register-dotenv-stub.mjs scripts/test-discord-admin-auth.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = mkdtempSync(path.join(tmpdir(), 'discord-admin-auth-'));
process.env.DB_FILE = path.join(DIR, 'auth.db');
process.env.ADMIN_EMAIL_1 = 'admin@example.test';
process.env.ADMIN_PASSWORD_1 = 'not-a-real-password-test-only';

const { getDb } = await import(path.join(ROOT, 'server', 'db.js'));
const auth = await import(path.join(ROOT, 'server', 'middleware', 'auth.js'));

let passed = 0, failed = 0;
const t = async (name, fn) => { try { await fn(); passed++; console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); } };

const db = getDb();
const mkUser = (email, role) => {
  db.prepare("INSERT OR IGNORE INTO users (email,password_hash,role,name,created_at) VALUES (?,?,?,?,0)").run(email, 'x', role, email);
  db.prepare("UPDATE users SET role=? WHERE email=?").run(role, email);
  return Number(db.prepare("SELECT id FROM users WHERE email=?").get(email).id);
};
const adminId = mkUser('admin@example.test', 'admin');
const customerId = mkUser('customer@example.test', 'client');
const imposterId = mkUser('imposter@example.test', 'admin'); // DB role admin, but not in config.admins
const bannedId = mkUser('banned-admin@example.test', 'admin');
db.prepare("UPDATE users SET status='banned' WHERE id=?").run(bannedId);

// Issue a real session with the real startSession, capturing the cookie it sets.
function sessionFor(userId, email) {
  let cookie = null;
  const res = { cookie: (name, value) => { cookie = value; } };
  auth.startSession(res, { id: userId, email }, '127.0.0.1');
  return cookie;
}
function gate(cookie) {
  const req = { cookies: cookie ? { instasmm_session: cookie } : {}, headers: {} };
  const out = { status: null, body: null, next: false };
  const res = { status(s) { out.status = s; return this; }, json(b) { out.body = b; return this; } };
  auth.requireAdmin(req, res, () => { out.next = true; });
  return out;
}

await t('no session cookie: 401, handler not reached', () => {
  const g = gate(null);
  assert.equal(g.status, 401); assert.equal(g.next, false);
});
await t('customer session: 403, cannot reach Discord admin endpoints', () => {
  const g = gate(sessionFor(customerId, 'customer@example.test'));
  assert.equal(g.status, 403); assert.equal(g.next, false);
});
await t('database role admin but email not in config.admins: 403 (config is the hard gate)', () => {
  const g = gate(sessionFor(imposterId, 'imposter@example.test'));
  assert.equal(g.status, 403); assert.equal(g.next, false);
});
await t('banned admin session: 401', () => {
  const g = gate(sessionFor(bannedId, 'banned-admin@example.test'));
  assert.equal(g.status, 401); assert.equal(g.next, false);
});
await t('expired admin session: 401', () => {
  const c = sessionFor(adminId, 'admin@example.test');
  db.prepare('UPDATE sessions SET expires_at=0').run();
  const g = gate(c);
  assert.equal(g.status, 401); assert.equal(g.next, false);
  db.prepare('UPDATE sessions SET expires_at=?').run(Date.now() + 3600_000); // restore for later tests
});
await t('real admin session: handler reached with req.user set', () => {
  const g = gate(sessionFor(adminId, 'admin@example.test'));
  assert.equal(g.next, true);
});
await t('forged or unknown cookie: 401', () => {
  const g = gate('0'.repeat(64));
  assert.equal(g.status, 401);
});

console.log('== Route wiring (source checks; HTTP tests BLOCKED without express)');
await t('admin.discordLogs.js applies requireAdmin before any route', () => {
  const src = readFileSync(path.join(ROOT, 'server', 'routes', 'admin.discordLogs.js'), 'utf8');
  const gateAt = src.indexOf('r.use(requireAdmin)');
  assert.ok(gateAt > 0, 'gate present');
  assert.ok(gateAt < src.indexOf('r.get('), 'gate precedes first route');
  assert.ok(gateAt < src.indexOf('r.put('));
  assert.ok(gateAt < src.indexOf('r.delete('));
});
await t('index.js mounts Discord admin routes at /api/admin/discord-logs', () => {
  const src = readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.ok(src.includes("app.use('/api/admin/discord-logs', adminDiscordLogsRoutes);"));
});
await t('admin.settings.js GET filters hidden keys (backup and Discord secrets)', () => {
  const src = readFileSync(path.join(ROOT, 'server', 'routes', 'admin.settings.js'), 'utf8');
  assert.ok(src.includes('isHiddenSettingKey(x.key)'));
});

console.log('== Security log listener (real logSecurity)');
await t('logSecurity notifies the listener with id, action and email; no password fields', () => {
  const seen = [];
  auth.setSecurityListener((e) => seen.push(e));
  auth.logSecurity(adminId, 'admin@example.test', 'admin_login', '127.0.0.1', null);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].action, 'admin_login');
  assert.equal(seen[0].userId, adminId);
  assert.ok(seen[0].id > 0, 'row id captured');
  const keys = Object.keys(seen[0]).join(',');
  assert.ok(!/password|hash|token|cookie|ip/i.test(keys), keys);
  auth.setSecurityListener(null);
});
await t('a throwing listener never breaks the security log write', () => {
  auth.setSecurityListener(() => { throw new Error('listener failed'); });
  const before = db.prepare('SELECT COUNT(*) c FROM security_logs').get().c;
  auth.logSecurity(null, 'x@example.test', 'failed_login', '127.0.0.1', null);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM security_logs').get().c, before + 1);
  auth.setSecurityListener(null);
});

console.log(`\n${passed} passed, ${failed} failed`);
rmSync(DIR, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
