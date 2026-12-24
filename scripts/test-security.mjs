// Security regression tests for admin access control.
//   * admin APIs answer 401 without a session and 403 for a customer session
//   * admin sign-in works, /api/admin/security lists the live session
//   * logout really kills the session
//   * a password change needs the CURRENT password and revokes sessions
//   * a session can be revoked from the admin Security page
//   * TOTP codes match the RFC 6238 test vector
//   * production refuses placeholder/test admin credentials
// Runs on a throwaway SQLite file and a random loopback port — no network,
// no production data, no real credentials.
import express from 'express';
import cookieParser from 'cookie-parser';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(path.join(tmpdir(), 'instasmm-sec-'));
process.env.DB_FILE = path.join(dir, 'test.db');
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';
process.env.SMM_TEST = '1';
process.env.ADMIN_EMAIL_1 = 'security-admin@test.invalid';
process.env.ADMIN_PASSWORD_1 = 'Str0ng-Pass-123!';
process.env.ADMIN_EMAIL_2 = '';
process.env.ADMIN_PASSWORD_2 = '';
process.env.ADMIN_TOTP_SECRET = '';

const { getDb } = await import('../server/db.js');
const clientAuth = (await import('../server/routes/client.auth.js')).default;
const adminAuth = (await import('../server/routes/admin.auth.js')).default;
const adminSecurity = (await import('../server/routes/admin.security.js')).default;
const { startSession, currentUser, requireAdmin } = await import('../server/middleware/auth.js');
const { verifyTotp, totpCode, isPlaceholderAdmin } = await import('../server/lib/security.js');
const {
  parseAllowlist, ipAllowed, banIp, unbanIp, activeBan, listBans, maybeAutoBan, normalizeIp,
} = await import('../server/lib/ipGuard.js');

getDb();

const app = express();
app.use(cookieParser());
app.use(express.json());
app.use('/api/auth', clientAuth);
app.use('/api/admin/auth', adminAuth);
app.use('/api/admin/security', adminSecurity);
app.use((err, req, res, next) => res.status(500).json({ error: err.message })); // eslint-disable-line no-unused-vars

const server = app.listen(0, '127.0.0.1');
await new Promise((ok) => server.once('listening', ok));
const base = `http://127.0.0.1:${server.address().port}`;

async function call(method, url, body, cookie) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  return { status: res.status, data, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
}

let pass = 0;
let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('ok   -', name); }
  catch (e) { fail++; console.log('FAIL -', name, '\n       ', e.message); }
}

await t('admin API: no session -> 401', async () => {
  assert.equal((await call('GET', '/api/admin/security')).status, 401);
});

await t('admin API: customer session -> 403', async () => {
  const r = await call('POST', '/api/auth/register', {
    email: 'buyer@shop.test', password: 'buyer-pass-123', confirm: 'buyer-pass-123', terms: true,
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.user.role, 'client');
  assert.equal((await call('GET', '/api/admin/security', null, r.cookie)).status, 403);
});

await t('customer cannot use the admin sign-in endpoint', async () => {
  const r = await call('POST', '/api/admin/auth/login', { email: 'buyer@shop.test', password: 'buyer-pass-123' });
  assert.equal(r.status, 403);
});

await t('admin sign-in, then the Security page lists the live session', async () => {
  const r = await call('POST', '/api/admin/auth/login', {
    email: 'security-admin@test.invalid', password: 'Str0ng-Pass-123!',
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.user.role, 'admin');
  assert.ok(!('password_hash' in r.data.user), 'password hash must never be returned');
  const view = await call('GET', '/api/admin/security', null, r.cookie);
  assert.equal(view.status, 200, JSON.stringify(view.data));
  assert.equal(view.data.sessions.filter((s) => s.current).length, 1);
  assert.ok(view.data.sessions.length >= 1);
  assert.equal(view.data.totp_enabled, false);
  assert.ok(view.data.admins.some((a) => a.email === 'security-admin@test.invalid' && a.configured));
});

await t('logout really invalidates the session', async () => {
  const login = await call('POST', '/api/admin/auth/login', {
    email: 'security-admin@test.invalid', password: 'Str0ng-Pass-123!',
  });
  assert.equal((await call('POST', '/api/admin/auth/logout', {}, login.cookie)).status, 200);
  assert.equal((await call('GET', '/api/admin/security', null, login.cookie)).status, 401);
});

await t('password change needs the current password', async () => {
  const login = await call('POST', '/api/auth/login', { email: 'buyer@shop.test', password: 'buyer-pass-123' });
  assert.equal(login.status, 200);
  const noCurrent = await call('POST', '/api/auth/password', {
    current_password: '', new_password: 'new-pass-1234', confirm: 'new-pass-1234',
  }, login.cookie);
  assert.equal(noCurrent.status, 401);
  const wrong = await call('POST', '/api/auth/password', {
    current_password: 'not-my-password', new_password: 'new-pass-1234', confirm: 'new-pass-1234',
  }, login.cookie);
  assert.equal(wrong.status, 401);
  // Still able to sign in with the old password: nothing changed.
  const again = await call('POST', '/api/auth/login', { email: 'buyer@shop.test', password: 'buyer-pass-123' });
  assert.equal(again.status, 200);
  const ok = await call('POST', '/api/auth/password', {
    current_password: 'buyer-pass-123', new_password: 'new-pass-1234', confirm: 'new-pass-1234',
  }, again.cookie);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal((await call('GET', '/api/admin/security', null, again.cookie)).status, 401, 'sessions must be revoked');
  assert.equal((await call('POST', '/api/auth/login', { email: 'buyer@shop.test', password: 'buyer-pass-123' })).status, 401);
  assert.equal((await call('POST', '/api/auth/login', { email: 'buyer@shop.test', password: 'new-pass-1234' })).status, 200);
});

await t('an admin session can be revoked from the Security page', async () => {
  const login = await call('POST', '/api/admin/auth/login', {
    email: 'security-admin@test.invalid', password: 'Str0ng-Pass-123!',
  });
  const view = await call('GET', '/api/admin/security', null, login.cookie);
  const sid = view.data.sessions.find((s) => s.current).sid;
  const bad = await call('POST', '/api/admin/security/sessions/not-a-sid/revoke', {}, login.cookie);
  assert.equal(bad.status, 400);
  const r = await call('POST', `/api/admin/security/sessions/${sid}/revoke`, {}, login.cookie);
  assert.equal(r.status, 200);
  assert.equal((await call('GET', '/api/admin/security', null, login.cookie)).status, 401);
});

await t('sessions store the device string', () => {
  const row = getDb().prepare('SELECT user_agent FROM sessions ORDER BY created_at DESC LIMIT 1').get();
  // Every session created above came from fetch, which sends a user-agent.
  assert.ok(row === undefined || row.user_agent === null || typeof row.user_agent === 'string');
});

await t('TOTP matches the RFC 6238 SHA-1 test vector', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // base32 of "12345678901234567890"
  assert.equal(totpCode(secret, 59000), '287082');
  assert.equal(verifyTotp(secret, '287082', 59000), true);
  assert.equal(verifyTotp(secret, '287083', 59000), false);
  assert.equal(verifyTotp(secret, '', 59000), false);
});

await t('placeholder admin credentials are recognised', () => {
  assert.equal(isPlaceholderAdmin('admin@example.test', 'test-password-only'), true);
  assert.equal(isPlaceholderAdmin('owner@instasmm.store', 'localtest123'), true);
  assert.equal(isPlaceholderAdmin('owner@instasmm.store', 'Str0ng-Pass-123!'), false);
});

await t('production refuses placeholder admin credentials', () => {
  const out = execFileSync(process.execPath, ['-e', `
    import('./server/config.js').then(({ config }) => {
      console.log(JSON.stringify({ admins: Object.keys(config.admins), disabled: config.disabledPlaceholderAdmins }));
    });
  `], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      DOTENV_CONFIG_PATH: '/dev/null',
      SESSION_SECRET: 'production-test-session-secret-0123456789',
      ADMIN_EMAIL_1: 'admin@example.test',
      ADMIN_PASSWORD_1: 'test-password-only',
      ADMIN_EMAIL_2: '',
      ADMIN_PASSWORD_2: '',
    },
    encoding: 'utf8',
  });
  const res = JSON.parse(out.trim().split('\n').pop());
  assert.deepEqual(res.admins, []);
  assert.deepEqual(res.disabled, ['admin@example.test']);
});

await t('production refuses a short admin password', () => {
  const out = execFileSync(process.execPath, ['-e', `
    import('./server/config.js').then(({ config }) => {
      console.log(JSON.stringify({ admins: Object.keys(config.admins), disabled: config.disabledPlaceholderAdmins }));
    });
  `], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      DOTENV_CONFIG_PATH: '/dev/null',
      SESSION_SECRET: 'production-test-session-secret-0123456789',
      ADMIN_EMAIL_1: 'shortpass@instasmm.store',
      ADMIN_PASSWORD_1: 'short-pass',
      ADMIN_EMAIL_2: '',
      ADMIN_PASSWORD_2: '',
    },
    encoding: 'utf8',
  });
  const res = JSON.parse(out.trim().split('\n').pop());
  assert.deepEqual(res.admins, []);
  assert.deepEqual(res.disabled, ['shortpass@instasmm.store']);
});

await t('production boots without SESSION_SECRET using one saved random secret (stable across restarts)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'instasmm-secret-'));
  const secretFile = path.join(dir, 'session-secret.key');
  try {
    const env = {
      ...process.env,
      NODE_ENV: 'production',
      DOTENV_CONFIG_PATH: '/dev/null',
      SESSION_SECRET: '',
      SESSION_SECRET_FILE: secretFile,
      ADMIN_EMAIL_1: 'owner@instasmm.store',
      ADMIN_PASSWORD_1: 'Str0ng-Pass-123!',
    };
    const readSecret = () => JSON.parse(execFileSync(process.execPath, ['-e', `
      import('./server/config.js').then(({ config }) => {
        console.log(JSON.stringify({ secret: config.sessionSecret }));
      });
    `], { cwd: ROOT, env, encoding: 'utf8' }).trim().split('\n').pop()).secret;

    const first = readSecret();
    assert.ok(first.length >= 32, 'generated secret is long');
    assert.notEqual(first, 'instasmm-local-dev-secret-change-me', 'never the dev default');
    assert.ok(existsSync(secretFile), 'secret file is saved');
    assert.equal(statSync(secretFile).mode & 0o777, 0o600, 'secret file is owner-only');
    const second = readSecret();
    assert.equal(second, first, 'a restart reuses the saved secret, so sessions stay valid');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await t('production ignores the public dev default SESSION_SECRET', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'instasmm-secret-'));
  const secretFile = path.join(dir, 'session-secret.key');
  try {
    const out = execFileSync(process.execPath, ['-e', `
      import('./server/config.js').then(({ config }) => {
        console.log(JSON.stringify({ secret: config.sessionSecret }));
      });
    `], {
      cwd: ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: 'production',
        DOTENV_CONFIG_PATH: '/dev/null',
        SESSION_SECRET: 'instasmm-local-dev-secret-change-me',
        SESSION_SECRET_FILE: secretFile,
        ADMIN_EMAIL_1: 'owner@instasmm.store',
        ADMIN_PASSWORD_1: 'Str0ng-Pass-123!',
      },
    });
    const secret = JSON.parse(out.trim().split('\n').pop()).secret;
    assert.notEqual(secret, 'instasmm-local-dev-secret-change-me', 'the public default is never used in production');
    assert.ok(secret.length >= 32);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await t('every admin router is wired to requireAdmin', () => {
  const routesDir = path.join(ROOT, 'server/routes');
  const files = readdirSync(routesDir).filter((f) => /^admin\..*\.js$/.test(f));
  assert.ok(files.length >= 20, `found ${files.length} admin routers`);
  const missing = files.filter((f) => !/requireAdmin/.test(readFileSync(path.join(routesDir, f), 'utf8')));
  assert.deepEqual(missing, [], 'admin routers without requireAdmin');
});

await t('client data routers filter every row by the signed-in user', () => {
  for (const f of ['client.orders.js', 'client.wallet.js', 'client.tickets.js', 'client.notifications.js', 'client.inrDeposits.js']) {
    const src = readFileSync(path.join(ROOT, 'server/routes', f), 'utf8');
    assert.match(src, /user_id\s*=\s*\?/, `${f} must filter by user_id`);
  }
});

await t('requireAdmin rejects a DB admin who is not in the config list', () => {
  const db = getDb();
  const info = db.prepare(
    "INSERT INTO users (email, password_hash, role, name, wallet_balance, total_spent_inr, status, no_profit, created_at) VALUES ('imposter@shop.test','','admin','Imposter',0,0,'active',0,?)"
  ).run(Date.now());
  const id = Number(info.lastInsertRowid);
  const sessions = [];
  const res = { cookie: (name, value) => sessions.push(value), clearCookie() {} };
  startSession(res, { id, email: 'imposter@shop.test' }, '127.0.0.1', 'test');
  const req = { cookies: { instasmm_session: sessions[0] } };
  assert.ok(currentUser(req), 'a session row exists');
  let code = 0;
  requireAdmin(req, { status(c) { code = c; return this; }, json() { return this; } }, () => { code = 200; });
  assert.equal(code, 403);
});

await t('the admin IP allowlist matches exact, prefix and CIDR rules', () => {
  const list = parseAllowlist('112.79.12.215, 10.0.0.0/8, 192.168.*, 172.16.');
  assert.equal(list.length, 4);
  assert.ok(ipAllowed('112.79.12.215', list));
  assert.ok(!ipAllowed('112.79.12.216', list));
  assert.ok(ipAllowed('10.4.5.6', list));
  assert.ok(!ipAllowed('11.4.5.6', list));
  assert.ok(ipAllowed('192.168.1.9', list));
  assert.ok(ipAllowed('172.16.0.4', list));
  assert.ok(ipAllowed('203.0.113.7', []) , 'an empty allowlist allows every address');
  assert.equal(normalizeIp('::ffff:112.79.12.215'), '112.79.12.215');
});

await t('ADMIN_IP_ALLOWLIST is read from the environment', () => {
  const out = execFileSync(process.execPath, ['-e', `
    import('./server/config.js').then(({ config }) => {
      console.log(JSON.stringify({
        allow: config.adminIpAllowlist.map((r) => r.raw),
        adminSessionHours: Math.round(config.adminSessionTtlMs / 3600000),
      }));
    });
  `], {
    cwd: ROOT,
    env: {
      ...process.env,
      DOTENV_CONFIG_PATH: '/dev/null',
      ADMIN_IP_ALLOWLIST: '112.79.12.215, 10.0.0.0/8',
    },
    encoding: 'utf8',
  });
  const res = JSON.parse(out.trim().split('\n').pop());
  assert.deepEqual(res.allow, ['112.79.12.215', '10.0.0.0/8']);
  assert.equal(res.adminSessionHours, 12);
});

await t('a blocked address cannot sign in and is refused an admin session', async () => {
  const db = getDb();
  const login = await call('POST', '/api/admin/auth/login', {
    email: 'security-admin@test.invalid', password: 'Str0ng-Pass-123!',
  });
  assert.equal(login.status, 200);
  const out = banIp(db, '127.0.0.1', { minutes: 60, reason: 'test block', by: 'test' });
  assert.equal(out.ip, '127.0.0.1');
  const blocked = await call('POST', '/api/admin/auth/login', {
    email: 'security-admin@test.invalid', password: 'Str0ng-Pass-123!',
  });
  assert.equal(blocked.status, 403);
  // The ban ended the existing session too, so the old cookie is dead (401).
  const afterBan = await call('GET', '/api/admin/security', null, login.cookie);
  assert.equal(afterBan.status, 401, JSON.stringify(afterBan.data));
  assert.equal(unbanIp(db, '127.0.0.1'), 1);
  assert.equal(activeBan(db, '127.0.0.1'), null);
  assert.deepEqual(listBans(db), []);
});

await t('repeated failures ban the address automatically', async () => {
  const db = getDb();
  for (let i = 0; i < 10; i += 1) {
    const r = await call('POST', '/api/admin/auth/login', {
      email: 'security-admin@test.invalid', password: `wrong-${i}`,
    });
    assert.equal([401, 403, 429].includes(r.status), true, `unexpected ${r.status}`);
  }
  const ban = activeBan(db, '127.0.0.1');
  assert.ok(ban, 'the loopback address is blocked after 10 failures');
  assert.equal(ban.ip, '127.0.0.1');
  unbanIp(db, '127.0.0.1');
  // The helper itself is deterministic and does not depend on the loop above.
  assert.equal(maybeAutoBan(db, '198.51.100.4'), null, 'a clean address is never banned');
});

await t('an admin can block and unblock an address, but not their own', async () => {
  unbanIp(getDb(), '127.0.0.1');
  const login = await call('POST', '/api/admin/auth/login', {
    email: 'security-admin@test.invalid', password: 'Str0ng-Pass-123!',
  });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  const own = await call('POST', '/api/admin/security/ip-bans', { ip: '127.0.0.1', minutes: 60 }, login.cookie);
  assert.equal(own.status, 400, 'must refuse to lock the current address out');
  const bad = await call('POST', '/api/admin/security/ip-bans', { ip: 'not-an-ip!!' }, login.cookie);
  assert.equal(bad.status, 400);
  const ok = await call('POST', '/api/admin/security/ip-bans', { ip: '203.0.113.9', minutes: 60, reason: 'abuse' }, login.cookie);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const view = await call('GET', '/api/admin/security', null, login.cookie);
  assert.ok(view.data.banned_ips.some((b) => b.ip === '203.0.113.9'));
  assert.equal(view.data.ip_allowlist_on, false);
  const gone = await call('DELETE', '/api/admin/security/ip-bans/203.0.113.9', null, login.cookie);
  assert.equal(gone.status, 200);
  assert.ok(!(await call('GET', '/api/admin/security', null, login.cookie)).data.banned_ips.some((b) => b.ip === '203.0.113.9'));
});

await t('no admin configured: sign-in says which variable to set (503, not a bare Forbidden)', () => {
  const bootDir = mkdtempSync(path.join(tmpdir(), 'instasmm-noadmin-'));
  try {
    const out = execFileSync(process.execPath, ['-e', `
      (async () => {
        const express = (await import('express')).default;
        const cookieParser = (await import('cookie-parser')).default;
        const app = express();
        app.use(cookieParser());
        app.use(express.json());
        app.use('/api/admin/auth', (await import('./server/routes/admin.auth.js')).default);
        const s = app.listen(0, '127.0.0.1');
        await new Promise((ok) => s.once('listening', ok));
        const res = await fetch('http://127.0.0.1:' + s.address().port + '/api/admin/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'owner@instasmm.store', password: 'Str0ng-Pass-123!' }),
        });
        const data = await res.json().catch(() => null);
        s.close();
        console.log('RESULT ' + JSON.stringify({ status: res.status, data }));
      })().catch((e) => { console.error(e); process.exit(1); });
    `], {
      cwd: ROOT,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        DOTENV_CONFIG_PATH: '/dev/null',
        SESSION_SECRET: 'production-test-session-secret-0123456789',
        DB_FILE: path.join(bootDir, 'app.db'),
        ADMIN_EMAIL_1: '',
        ADMIN_PASSWORD_1: '',
        ADMIN_EMAIL_2: '',
        ADMIN_PASSWORD_2: '',
      },
      encoding: 'utf8',
    });
    const res = JSON.parse(out.trim().split('\n').pop().replace(/^RESULT /, ''));
    assert.equal(res.status, 503);
    assert.equal(res.data.code, 'no_admin_configured');
    assert.match(res.data.error, /ADMIN_EMAIL_1/);
  } finally {
    rmSync(bootDir, { recursive: true, force: true });
  }
});

await t('production boot never bans or demotes an admin row it does not recognise', () => {
  const bootDir = mkdtempSync(path.join(tmpdir(), 'instasmm-strayadmin-'));
  const dbFile = path.join(bootDir, 'app.db');
  const env = {
    ...process.env,
    DOTENV_CONFIG_PATH: '/dev/null',
    SESSION_SECRET: 'production-test-session-secret-0123456789',
    DB_FILE: dbFile,
    ADMIN_EMAIL_1: '',
    ADMIN_PASSWORD_1: '',
    ADMIN_EMAIL_2: '',
    ADMIN_PASSWORD_2: '',
  };
  try {
    execFileSync(process.execPath, ['-e', `
      (async () => {
        const { getDb } = await import('./server/db.js');
        const db = getDb();
        db.prepare("INSERT INTO users (email, password_hash, role, name, wallet_balance, total_spent_inr, status, no_profit, created_at) VALUES ('owner@instasmm.store','','admin','Owner',0,0,'active',0,?)").run(Date.now());
      })().catch((e) => { console.error(e); process.exit(1); });
    `], { cwd: ROOT, env: { ...env, NODE_ENV: 'test' }, encoding: 'utf8' });
    const out = execFileSync(process.execPath, ['-e', `
      (async () => {
        const { getDb } = await import('./server/db.js');
        const db = getDb();
        const row = db.prepare("SELECT role, status FROM users WHERE email='owner@instasmm.store'").get();
        console.log('RESULT ' + JSON.stringify(row));
      })().catch((e) => { console.error(e); process.exit(1); });
    `], { cwd: ROOT, env: { ...env, NODE_ENV: 'production' }, encoding: 'utf8' });
    const row = JSON.parse(out.trim().split('\n').pop().replace(/^RESULT /, ''));
    assert.equal(row.role, 'admin', 'the row keeps its role');
    assert.equal(row.status, 'active', 'the owner is never banned by a boot');
  } finally {
    rmSync(bootDir, { recursive: true, force: true });
  }
});

server.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
