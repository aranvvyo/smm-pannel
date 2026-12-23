// Admin network guard.
//   * An optional allowlist (ADMIN_IP_ALLOWLIST): when it is not empty, an
//     admin sign-in and every admin API call must come from a listed address.
//   * A persistent ban list (table admin_ip_bans): a banned address can never
//     sign in, and its admin session stops answering.
// Nothing here reads a secret. Addresses only.

// One canonical form for comparisons: lowercase, no IPv4-mapped prefix.
export function normalizeIp(raw) {
  let ip = String(raw || '').trim().toLowerCase();
  if (!ip) return '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return ip;
}

function ipv4ToInt(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = (n << 8) + v;
  }
  return n >>> 0;
}

// Accepts: exact address (112.79.12.215), CIDR (112.79.12.0/24),
// prefix with "*" (112.79.*) or prefix with "." (112.79.).
export function parseIpRule(rule) {
  const s = normalizeIp(rule);
  if (!s) return null;
  if (s.includes('/')) {
    const [base, bitsRaw] = s.split('/');
    const bits = Number(bitsRaw);
    const net = ipv4ToInt(base);
    if (net == null || !Number.isInteger(bits) || bits < 0 || bits > 32) return null;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return { kind: 'cidr', raw: s, net: (net & mask) >>> 0, mask };
  }
  if (s.endsWith('*')) {
    const prefix = s.slice(0, -1);
    return prefix ? { kind: 'prefix', raw: s, prefix } : null;
  }
  if (s.endsWith('.')) return { kind: 'prefix', raw: s, prefix: s };
  return { kind: 'exact', raw: s, value: s };
}

export function parseAllowlist(input) {
  return String(input || '')
    .split(/[\s,;]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .map(parseIpRule)
    .filter(Boolean);
}

export function ipMatchesRule(ip, rule) {
  const v = normalizeIp(ip);
  if (!v || !rule) return false;
  if (rule.kind === 'exact') return v === rule.value;
  if (rule.kind === 'prefix') return v.startsWith(rule.prefix);
  const n = ipv4ToInt(v);
  return n != null && ((n & rule.mask) >>> 0) === rule.net;
}

// An empty allowlist means "no restriction" (the default).
export function ipAllowed(ip, list = []) {
  if (!list.length) return true;
  return list.some((rule) => ipMatchesRule(ip, rule));
}

// A ban row is active while its expiry is empty (permanent) or in the future.
export function activeBan(db, ip) {
  const value = normalizeIp(ip);
  if (!value) return null;
  const row = db.prepare(
    'SELECT ip, reason, created_by, created_at, expires_at FROM admin_ip_bans WHERE ip=?'
  ).get(value);
  if (!row) return null;
  if (row.expires_at != null && Number(row.expires_at) <= Date.now()) return null;
  return row;
}

export function listBans(db) {
  const now = Date.now();
  return db.prepare(
    'SELECT ip, reason, created_by, created_at, expires_at FROM admin_ip_bans ORDER BY created_at DESC'
  ).all().map((r) => ({
    ip: r.ip,
    reason: r.reason || null,
    created_by: r.created_by || null,
    created_at: Number(r.created_at),
    expires_at: r.expires_at == null ? null : Number(r.expires_at),
    expired: r.expires_at != null && Number(r.expires_at) <= now,
  }));
}

// minutes = 0 means "until removed by an admin".
export function banIp(db, ip, { minutes = 0, reason = '', by = '' } = {}) {
  const value = normalizeIp(ip);
  if (!value || !/^[0-9a-f:.]{3,64}$/.test(value)) throw new Error('A valid IP address is required.');
  const now = Date.now();
  const expires = Number(minutes) > 0 ? now + Number(minutes) * 60000 : null;
  const exists = db.prepare('SELECT ip FROM admin_ip_bans WHERE ip=?').get(value);
  if (exists) {
    db.prepare('UPDATE admin_ip_bans SET reason=?, created_by=?, created_at=?, expires_at=? WHERE ip=?')
      .run(reason || null, by || null, now, expires, value);
  } else {
    db.prepare('INSERT INTO admin_ip_bans (ip, reason, created_by, created_at, expires_at) VALUES (?,?,?,?,?)')
      .run(value, reason || null, by || null, now, expires);
  }
  // A banned address keeps no live session. Returned so the caller can audit.
  // Older rows may hold the IPv4-mapped form, so both are cleared.
  const dead = db.prepare('DELETE FROM sessions WHERE ip=? OR ip=?').run(value, `::ffff:${value}`);
  return { ip: value, expires_at: expires, sessions_revoked: Number(dead?.changes ?? 0) };
}

export function unbanIp(db, ip) {
  const value = normalizeIp(ip);
  if (!value) return 0;
  const info = db.prepare('DELETE FROM admin_ip_bans WHERE ip=?').run(value);
  return Number(info?.changes ?? 0);
}

export const AUTO_BAN_WINDOW_MS = 15 * 60 * 1000;
export const AUTO_BAN_MAX = 10;
export const AUTO_BAN_MINUTES = 24 * 60;

// After a failed admin sign-in, ban the address automatically when it reached
// AUTO_BAN_MAX failures in AUTO_BAN_WINDOW_MS. Returns the ban result or null.
export function maybeAutoBan(db, ip, opts = {}) {
  const value = normalizeIp(ip);
  if (!value) return null;
  const {
    max = AUTO_BAN_MAX, windowMs = AUTO_BAN_WINDOW_MS, minutes = AUTO_BAN_MINUTES,
  } = opts;
  if (activeBan(db, value)) return null;
  const since = Date.now() - windowMs;
  const row = db.prepare(
    `SELECT COUNT(*) AS n FROM security_logs
     WHERE ip=? AND created_at > ?
       AND action IN ('failed_admin_login','failed_admin_totp','admin_ip_blocked','admin_login_rate_limited')`
  ).get(value, since);
  if (Number(row?.n || 0) < max) return null;
  return banIp(db, value, {
    minutes,
    reason: `Automatic ban: ${Number(row.n)} failed admin sign-ins in ${Math.round(windowMs / 60000)} minutes.`,
    by: 'automatic',
  });
}
