import { createHash, randomBytes } from 'node:crypto';
import { config } from '../config.js';
import { getDb } from '../db.js';
import { activeBan, ipAllowed, normalizeIp } from '../lib/ipGuard.js';

const COOKIE_NAME = 'instasmm_session';
export const SESSION_COOKIE = COOKIE_NAME;

// ---------------------------------------------------------------------------
// Session + role authorization.
//   - HttpOnly, SameSite=strict, persistent ~30d cookie.
//   - Session token stored hashed (SHA-256) in DB.
//   - Admin gate is strictly enforced here AND by mounting admin routers under
//     /api/admin with this guard first — a client session can never touch them.
// ---------------------------------------------------------------------------

function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

// Public handling for a session token: the admin Security page shows a short,
// non-reusable id (the hash prefix of a 256-bit random token).
export function sessionId(token) {
  if (!token) return null;
  return tokenHash(token).slice(0, 16);
}

export function currentSessionId(req) {
  return sessionId(req?.cookies?.[COOKIE_NAME]);
}

// One session per account: a new sign-in replaces the old one, so a stolen
// cookie stops working as soon as the owner signs in again.
export function startSession(res, user, ip, userAgent, ttlMs = config.sessionTtlMs) {
  const db = getDb();
  const token = randomBytes(32).toString('hex');
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : config.sessionTtlMs;
  const expires = Date.now() + ttl;
  const ua = String(userAgent || '').slice(0, 255) || null;
  db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
  db.prepare('INSERT INTO sessions (token_hash, user_id, ip, user_agent, expires_at, created_at) VALUES (?,?,?,?,?,?)')
    .run(tokenHash(token), user.id, normalizeIp(ip) || ip, ua, expires, Date.now());
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    maxAge: ttl,
    path: '/',
  });
}

export function logout(sessionToken) {
  if (!sessionToken) return;
  getDb().prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash(sessionToken));
}

// Read current session user from request cookie (no DB write). Returns user row
// or null. Also enforces ban.
export function currentUser(req) {
  const token = req.cookies?.[COOKIE_NAME];
  if (!token) return null;
  const row = getDb().prepare(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash=? AND s.expires_at > ?`
  ).get(tokenHash(token), Date.now());
  if (!row) return null;
  if (row.status === 'banned') return null; // banned sessions are dead
  return row;
}

// Compute the effective role for an email. Admin status is locked to the
// hardcoded config list — the DB role column can never widen access.
export function roleForEmail(email) {
  // Object.hasOwn: `in` also matches inherited keys like '__proto__'.
  return Object.hasOwn(config.admins, String(email || '').toLowerCase()) ? 'admin' : 'client';
}

export function requireAuth(req, res, next) {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Not authenticated.' });
  req.user = user;
  next();
}

export function requireAdmin(req, res, next) {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Not authenticated.' });
  // Hard gate: force admin email check, not just the DB role flag.
  if (user.role !== 'admin' || !Object.hasOwn(config.admins, String(user.email || '').toLowerCase())) {
    return res.status(403).json({ error: 'Forbidden.' });
  }
  // Network gate: a banned address, or an address outside the allowlist when
  // one is configured, cannot use an admin session even with a valid cookie.
  const denial = adminIpDenial(getDb(), requestIp(req));
  if (denial) {
    if (denial.banned) {
      logSecurity(user.id, user.email, 'admin_api_blocked_ip', requestIp(req),
        'Admin API refused: address is blocked.', req.headers?.['user-agent']);
    }
    return res.status(denial.code).json({ error: denial.reason, code: denial.code === 403 && denial.banned ? 'ip_blocked' : undefined });
  }
  req.user = user;
  next();
}

// The client address used for network decisions. Behind a proxy the socket
// address is the proxy, so the platform header is used only when the host
// explicitly asks for it (ADMIN_TRUST_PROXY_HEADERS=1).
export function requestIp(req) {
  if (!req) return '';
  if (config.trustProxyHeaders) {
    const first = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
    if (first) return normalizeIp(first);
  }
  const socketIp = req.socket?.remoteAddress;
  if (socketIp) return normalizeIp(socketIp);
  return req.headers ? normalizeIp(clientIp(req)) : '';
}

// { code, reason, banned } when this address may not use the admin panel,
// otherwise null. A ban always wins over the allowlist.
export function adminIpDenial(db, ip) {
  const value = normalizeIp(ip);
  const ban = activeBan(db, value);
  if (ban) return { code: 403, banned: true, reason: 'This network address is blocked for admin access.' };
  if (!ipAllowed(value, config.adminIpAllowlist)) {
    return { code: 403, banned: false, reason: 'This network address is not allowed to use the admin panel.' };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Login throttling (in-memory, lightweight). 5 attempts / 15 min per key.
// ---------------------------------------------------------------------------
const attempts = new Map();
function prune() {
  const cut = Date.now() - 15 * 60 * 1000;
  for (const [k, v] of attempts) if (v.ts < cut) attempts.delete(k);
}
export function checkRateLimit(key, max = 5) {
  prune();
  const rec = attempts.get(key);
  if (rec && rec.count >= max && Date.now() - rec.ts < 15 * 60 * 1000) return false;
  return true;
}
export function recordAttempt(key) {
  prune();
  const rec = attempts.get(key);
  attempts.set(key, { count: (rec?.count || 0) + 1, ts: Date.now() });
}
export function clearAttempts(key) {
  attempts.delete(key);
}

export function clientIp(req) {
  return (req.headers['x-forwarded-for']?.split(',')[0]?.trim())
    || req.socket?.remoteAddress
    || 'unknown';
}

// Client address for SECURITY decisions (rate limiting). Behind a proxy the
// socket address is the proxy, so every customer would share one bucket; the
// first X-Forwarded-For hop is used ONLY when the operator sets
// ADMIN_TRUST_PROXY_HEADERS=1 (the same switch the admin allowlist uses).
// Otherwise the header stays attacker-controlled and is never a limit key.
export function rateLimitIp(req) {
  if (config.trustProxyHeaders) {
    const first = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
    if (first) return normalizeIp(first) || first;
  }
  return normalizeIp(req.socket?.remoteAddress) || req.socket?.remoteAddress || 'unknown';
}

// In-memory sliding-window limiter for signup, password change and deposit
// creation. Per process, like the login throttle: a flood guard, not a durable
// security boundary. Returns false when the key is over its allowance.
const limitBuckets = new Map();
const LIMIT_MAX_KEYS = 5000;
export function takeLimit(key, max, windowMs) {
  const now = Date.now();
  const recent = (limitBuckets.get(key) || []).filter((t) => now - t < windowMs);
  if (recent.length >= max) { limitBuckets.set(key, recent); return false; }
  recent.push(now);
  limitBuckets.set(key, recent);
  if (limitBuckets.size > LIMIT_MAX_KEYS) {
    for (const [k, v] of limitBuckets) {
      if (!v.length || now - v[v.length - 1] > windowMs) limitBuckets.delete(k);
      if (limitBuckets.size <= LIMIT_MAX_KEYS) break;
    }
  }
  return true;
}

// `detail` (optional) carries audit context — the stated reason,
// deposit references, amounts — for events that require one. It is
// stored in its own column so `ip` always holds an address.
// Optional listener for security events (Discord logging). Registered once at
// startup from index.js so this module does not depend on Discord code. A
// listener failure never affects the security log write.
let securityListener = null;
export function setSecurityListener(fn) { securityListener = typeof fn === 'function' ? fn : null; }

export function logSecurity(userId, email, action, ip, detail = null, userAgent = null) {
  const at = Date.now();
  const ua = userAgent == null ? null : String(userAgent).slice(0, 255);
  const r = getDb().prepare('INSERT INTO security_logs (user_id, email, action, ip, detail, ua, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(userId || null, email || null, action, ip || null, detail, ua, at);
  if (securityListener) {
    try { securityListener({ id: Number(r?.lastInsertRowid) || 0, userId: userId || null, email: email || null, action, at }); }
    catch { /* logging must never break the request */ }
  }
}