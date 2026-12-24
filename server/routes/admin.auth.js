import { Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { getDb } from '../db.js';
import { config, refusedAdminPasswordMatches } from '../config.js';
import {
  currentUser, requireAdmin, clientIp, rateLimitIp, logSecurity,
  startSession, logout, checkRateLimit, recordAttempt, clearAttempts,
  adminIpDenial, requestIp,
} from '../middleware/auth.js';
import { verifyTotp, isValidTotpSecret } from '../lib/security.js';
import { maybeAutoBan } from '../lib/ipGuard.js';
import { sendErr } from './_helpers.js';

const r = Router();

// Constant-time comparison for the hardcoded config passwords —
// plain === short-circuits on the first differing byte.
function safeEqual(a, b) {
  const ab = Buffer.from(String(a ?? ''));
  const bb = Buffer.from(String(b ?? ''));
  if (ab.length === 0 || bb.length === 0 || ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// A broad per-email bucket in addition to the per-address one: an attacker who
// rotates IP addresses still cannot hammer one admin account.
const EMAIL_WINDOW_MAX = 20;

// POST /api/admin/auth/login — admin-only gateway. The credential list is the
// hardcoded config — the DB can never elevate a client to an admin.
r.post('/login', (req, res) => {
  const { email, password, totp } = req.body || {};
  const ip = clientIp(req);
  const ua = String(req.headers['user-agent'] || '').slice(0, 255);
  const clean = String(email || '').trim().toLowerCase();

  // Admin credentials are high-value: the same 5-attempts / 15-min
  // throttle as client login, keyed on the UNSPOOFABLE socket
  // address (X-Forwarded-For must never gate a security decision).
  const throttleKey = `adm:${clean}|${rateLimitIp(req)}`;
  const emailKey = `adm-email:${clean}`;

  // Admin access is locked to the config list — a non-listed email
  // (including an existing CLIENT account) can never authenticate
  // here, and a client's DB password must never promote a row: the
  // DB role column can never widen privilege.
  const listed = Object.hasOwn(config.admins, clean);
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE email=?').get(clean);

  const throttled = () => !checkRateLimit(throttleKey) || !checkRateLimit(emailKey, EMAIL_WINDOW_MAX);

  // Network gate first: a blocked address, or an address outside the
  // allowlist, learns nothing about the credentials.
  const denied = adminIpDenial(db, requestIp(req));
  if (denied) {
    logSecurity(null, clean, 'admin_ip_blocked', ip, denied.reason, ua);
    return sendErr(res, 403, denied.reason);
  }

  // When the host has no admin account at all, every email gets the same
  // answer. This leaks nothing about who is an admin, and it tells the owner
  // exactly which variable to set instead of a bare "Forbidden."
  if (!Object.keys(config.admins).length) {
    if (refusedAdminPasswordMatches(clean, password)) {
      logSecurity(null, clean, 'admin_login_refused_weak_password', ip, null, ua);
      return sendErr(res, 403, 'This admin password is too short or a test password, so production refuses it. Set ADMIN_PASSWORD_1 to at least 12 characters in the server environment and restart.', 'weak_admin_password');
    }
    logSecurity(null, clean, 'admin_login_no_admin_configured', ip, null, ua);
    return sendErr(res, 503,
      'No admin account is configured on this server. Set ADMIN_EMAIL_1 and ADMIN_PASSWORD_1 (12 or more characters) in the host environment, then restart.',
      'no_admin_configured');
  }

  // One place for a failed attempt: audit it, then ban the address when it
  // reached the automatic-ban threshold.
  const autoBan = () => {
    const banned = maybeAutoBan(db, ip);
    if (banned) logSecurity(null, clean, 'admin_ip_banned', ip, banned.reason, ua);
    return banned;
  };
  const noteFailure = (action) => {
    logSecurity(user?.id || null, clean, action, ip, null, ua);
    autoBan();
  };

  if (!listed) {
    // The right password for an account that production refused (too short or a
    // test password): say why. Someone without the password still gets 403 only.
    if (refusedAdminPasswordMatches(clean, password)) {
      logSecurity(null, clean, 'admin_login_refused_weak_password', ip, null, ua);
      return sendErr(res, 403, 'This admin password is too short or a test password, so production refuses it. Set ADMIN_PASSWORD_1 (or _2/_3) to at least 12 characters in the server environment and restart.');
    }
    if (throttled()) {
      logSecurity(null, clean, 'admin_login_rate_limited', ip, null, ua);
      autoBan();
      return sendErr(res, 429, 'Too many attempts. Try again in a few minutes.');
    }
    recordAttempt(throttleKey);
    recordAttempt(emailKey);
    noteFailure('failed_admin_login');
    return sendErr(res, 403, 'Forbidden.');
  }

  // Verify FIRST. A correct credential is never throttled: the
  // throttle slows wrong-password guessing — it must not lock the
  // legitimate owner out of their own account (a wrong-password
  // flood from anyone who knows the admin email would otherwise be
  // a built-in denial of service). Only failures are counted and
  // throttled, so brute-force protection is unchanged: 5 failures
  // per 15-minute window per (admin email, socket address), and a
  // full bucket answers 429 exactly as before.
  const passwordOk = safeEqual(password, config.admins[clean]);

  if (!passwordOk) {
    if (throttled()) {
      logSecurity(null, clean, 'admin_login_rate_limited', ip, null, ua);
      autoBan();
      return sendErr(res, 429, 'Too many attempts. Try again in a few minutes.');
    }
    recordAttempt(throttleKey);
    recordAttempt(emailKey);
    noteFailure('failed_admin_login');
    return sendErr(res, 401, 'Invalid admin credentials.');
  }

  // Optional second factor. Enabled only when a valid base-32 secret is set.
  if (config.adminTotpSecret) {
    if (!isValidTotpSecret(config.adminTotpSecret)) {
      logSecurity(user?.id || null, clean, 'admin_totp_misconfigured', ip, null, ua);
      return sendErr(res, 503, 'Two-factor authentication is misconfigured on the server.', 'totp_misconfigured');
    }
    if (!verifyTotp(config.adminTotpSecret, totp)) {
      const missing = !String(totp || '').trim();
      if (!throttled()) {
        logSecurity(null, clean, 'admin_login_rate_limited', ip, null, ua);
        autoBan();
        return sendErr(res, 429, 'Too many attempts. Try again in a few minutes.');
      }
      recordAttempt(throttleKey);
      recordAttempt(emailKey);
      noteFailure('failed_admin_totp');
      return missing
        ? sendErr(res, 401, 'Enter the 6-digit code from your authenticator app.', 'totp_required')
        : sendErr(res, 401, 'That authenticator code is not valid.', 'totp_invalid');
    }
  }

  {
    let admin = user;
    if (!admin) {
      // First-ever login for a listed admin: create the account
      // from config — only after the password verified.
      const now = Date.now();
      const info = db.prepare(
        `INSERT INTO users (email, password_hash, role, name, wallet_balance, total_spent_inr, status, no_profit, created_at)
         VALUES (?,?,?,?,0,0,'active',0,?)`
      ).run(clean, '', 'admin', 'Admin', now);
      admin = db.prepare('SELECT * FROM users WHERE id=?').get(Number(info.lastInsertRowid));
    }
    // The password just matched the host environment, which alone decides who
    // an admin is. A leftover 'banned' flag on the row (an older production boot
    // used to set it on the owner's own account) must not lock the owner out:
    // restore it, and leave a security record of the change.
    if (admin.status !== 'active') {
      db.prepare("UPDATE users SET status='active' WHERE id=?").run(admin.id);
      logSecurity(admin.id, admin.email, 'admin_status_restored', ip, `Account was "${String(admin.status).slice(0, 20)}"; restored after a correct admin password.`, ua);
      admin = db.prepare('SELECT * FROM users WHERE id=?').get(admin.id);
    }
    clearAttempts(throttleKey);
    clearAttempts(emailKey);
    // A sign-in from an address this admin never used before is worth an
    // alert. Computed BEFORE the new admin_login row is written.
    const seenBefore = db.prepare("SELECT 1 AS x FROM security_logs WHERE action='admin_login' AND email=? LIMIT 1").get(admin.email);
    const seenIp = db.prepare("SELECT 1 AS x FROM security_logs WHERE action='admin_login' AND email=? AND ip=? LIMIT 1").get(admin.email, ip);
    db.prepare(`UPDATE users SET role='admin', last_login_at=? WHERE id=?`).run(Date.now(), admin.id);
    logSecurity(admin.id, admin.email, 'admin_login', ip, null, ua);
    if (seenBefore && !seenIp) {
      logSecurity(admin.id, admin.email, 'admin_login_new_ip', ip, `First sign-in from ${ip}`, ua);
    }
    startSession(res, admin, ip, ua, config.adminSessionTtlMs);
    return res.json({ user: safe(admin) });
  }
});

// GET /api/admin/auth/me
r.get('/me', requireAdmin, (req, res) => res.json({ user: safe(req.user) }));

// POST /api/admin/auth/logout
r.post('/logout', (req, res) => {
  const token = req.cookies?.instasmm_session;
  if (token) {
    const u = currentUser(req);
    if (u) logSecurity(u.id, u.email, 'admin_logout', clientIp(req), null, req.headers['user-agent']);
    logout(token);
  }
  res.clearCookie('instasmm_session', { path: '/' });
  return res.json({ ok: true });
});

function safe(u) {
  const { password_hash, ...rest } = u;
  return rest;
}

export default r;
