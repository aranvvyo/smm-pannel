import { Router } from 'express';
import { getDb } from '../db.js';
import { config } from '../config.js';
import {
  requireAdmin, logSecurity, clientIp, currentSessionId, sessionId, SESSION_COOKIE,
  requestIp,
} from '../middleware/auth.js';
import {
  banIp, unbanIp, listBans, activeBan, ipAllowed, normalizeIp,
} from '../lib/ipGuard.js';
import { fmtIST } from '../lib/ist.js';

const r = Router();
r.use(requireAdmin);

const SID_RE = /^[0-9a-f]{16}$/;

// Short device label from a user-agent string. Never a security decision —
// display only.
function deviceLabel(ua) {
  const s = String(ua || '');
  if (!s) return 'Unknown device';
  const os = /Windows/i.test(s) ? 'Windows'
    : /iPhone|iPad|iOS/i.test(s) ? 'iOS'
      : /Android/i.test(s) ? 'Android'
        : /Mac OS X|Macintosh/i.test(s) ? 'macOS'
          : /Linux/i.test(s) ? 'Linux'
            : 'Other';
  const browser = /Edg\//i.test(s) ? 'Edge'
    : /OPR\/|Opera/i.test(s) ? 'Opera'
      : /Chrome\//i.test(s) ? 'Chrome'
        : /Firefox\//i.test(s) ? 'Firefox'
          : /Safari\//i.test(s) ? 'Safari'
            : 'Browser';
  return `${browser} on ${os}`;
}

const AUTH_ACTIONS = [
  'admin_login', 'admin_logout', 'failed_admin_login', 'blocked_admin_login',
  'failed_admin_totp', 'admin_login_rate_limited', 'admin_totp_misconfigured',
  'admin_disabled_insecure_credentials', 'revoke_session', 'revoke_all_sessions',
  'password_change', 'failed_password_change',
  'admin_login_new_ip', 'admin_ip_blocked', 'admin_ip_banned', 'admin_ip_unbanned',
  'admin_api_blocked_ip',
];

const placeholders = AUTH_ACTIONS.map(() => '?').join(',');

// GET /api/admin/security — sessions, admin accounts, sign-in activity.
r.get('/', (req, res) => {
  const db = getDb();
  const now = Date.now();
  const meSid = currentSessionId(req);

  const sessions = db.prepare(
    `SELECT s.token_hash, s.ip, s.user_agent, s.created_at, s.expires_at, u.email, u.role
     FROM sessions s JOIN users u ON u.id = s.user_id
     ORDER BY s.created_at DESC LIMIT 200`
  ).all().map((s) => {
    const sid = String(s.token_hash).slice(0, 16);
    return {
      sid,
      email: s.email,
      role: s.role,
      ip: s.ip || null,
      device: deviceLabel(s.user_agent),
      user_agent: s.user_agent || null,
      created_at: Number(s.created_at),
      created_ist: fmtIST(Number(s.created_at)),
      expires_at: Number(s.expires_at),
      expires_ist: fmtIST(Number(s.expires_at)),
      expired: Number(s.expires_at) <= now,
      current: sid === meSid,
    };
  });

  const configured = Object.keys(config.admins);
  const rows = db.prepare(
    `SELECT id, email, role, status, last_login_at FROM users
     WHERE role='admin' OR lower(email) IN (${configured.length ? configured.map(() => '?').join(',') : "''"})
     ORDER BY email`
  ).all(...configured.map((e) => e.toLowerCase()));

  const admins = rows.map((u) => ({
    id: u.id,
    email: u.email,
    role: u.role,
    status: u.status,
    configured: configured.includes(String(u.email).toLowerCase()),
    last_login_at: u.last_login_at ? Number(u.last_login_at) : null,
    last_login_ist: u.last_login_at ? fmtIST(Number(u.last_login_at)) : null,
    active_sessions: sessions.filter((s) => s.email === u.email && !s.expired).length,
  }));

  const since = now - 24 * 60 * 60 * 1000;
  const failActions = ['failed_admin_login', 'blocked_admin_login', 'failed_admin_totp', 'admin_login_rate_limited'];
  const failMarks = failActions.map(() => '?').join(',');
  const ipStats = db.prepare(
    `SELECT ip, COUNT(*) AS attempts, MAX(created_at) AS last_at FROM security_logs
     WHERE action IN (${failMarks}) AND created_at > ? AND ip IS NOT NULL
     GROUP BY ip ORDER BY attempts DESC LIMIT 20`
  ).all(...failActions, since);
  const emailStats = db.prepare(
    `SELECT email, COUNT(*) AS attempts, MAX(created_at) AS last_at FROM security_logs
     WHERE action IN (${failMarks}) AND created_at > ? AND email IS NOT NULL
     GROUP BY email ORDER BY attempts DESC LIMIT 20`
  ).all(...failActions, since);

  const lastSuccess = db.prepare(
    `SELECT ip, MAX(created_at) AS last_at FROM security_logs
     WHERE action='admin_login' GROUP BY ip`
  ).all();

  const alerts = [];
  for (const s of ipStats) {
    if (Number(s.attempts) >= 3) {
      const ok = lastSuccess.find((x) => x.ip === s.ip);
      alerts.push({
        kind: 'failed_logins_ip',
        label: `${s.attempts} failed admin sign-ins from ${s.ip}`,
        ip: s.ip,
        attempts: Number(s.attempts),
        last_at: Number(s.last_at),
        last_ist: fmtIST(Number(s.last_at)),
        succeeded_after: Boolean(ok && Number(ok.last_at) >= Number(s.last_at)),
      });
    }
  }
  for (const s of emailStats) {
    if (Number(s.attempts) >= 5) {
      alerts.push({
        kind: 'failed_logins_email',
        label: `${s.attempts} failed sign-ins for ${s.email}`,
        email: s.email,
        attempts: Number(s.attempts),
        last_at: Number(s.last_at),
        last_ist: fmtIST(Number(s.last_at)),
      });
    }
  }

  const events = db.prepare(
    `SELECT id, email, action, ip, detail, ua, created_at FROM security_logs
     WHERE action IN (${placeholders}) ORDER BY created_at DESC LIMIT 100`
  ).all(...AUTH_ACTIONS).map((e) => ({ ...e, created_ist: fmtIST(Number(e.created_at)) }));

  const nowIp = requestIp(req);
  const bans = listBans(getDb()).map((b) => ({
    ...b,
    created_ist: fmtIST(b.created_at),
    expires_ist: b.expires_at ? fmtIST(b.expires_at) : null,
  })).filter((b) => !b.expired);

  return res.json({
    totp_enabled: Boolean(config.adminTotpSecret),
    placeholder_guard: process.env.NODE_ENV === 'production',
    session_hours: Math.round(config.sessionTtlMs / 3600000),
    admin_session_hours: Math.round(config.adminSessionTtlMs / 3600000),
    // Network controls for the admin panel.
    ip_allowlist: config.adminIpAllowlist.map((rule) => rule.raw),
    ip_allowlist_on: config.adminIpAllowlist.length > 0,
    your_ip: nowIp,
    you_are_allowed: ipAllowed(nowIp, config.adminIpAllowlist) && !activeBan(getDb(), nowIp),
    banned_ips: bans,
    auto_ban: { max_failures: 10, window_minutes: 15, ban_hours: 24 },
    current_sid: meSid,
    admins,
    sessions,
    alerts,
    events,
  });
});

// POST /api/admin/security/sessions/revoke-others — sign out every other
// session of the signed-in admin.
r.post('/sessions/revoke-others', (req, res) => {
  const token = req.cookies?.[SESSION_COOKIE];
  const keep = sessionId(token);
  const db = getDb();
  const info = keep
    ? db.prepare('DELETE FROM sessions WHERE user_id=? AND substr(token_hash,1,16) <> ?').run(req.user.id, keep)
    : db.prepare('DELETE FROM sessions WHERE user_id=?').run(req.user.id);
  logSecurity(req.user.id, req.user.email, 'revoke_session', clientIp(req),
    `Signed out ${Number(info?.changes ?? 0)} other session(s)`, req.headers['user-agent']);
  return res.json({ ok: true, revoked: Number(info?.changes ?? 0) });
});

// POST /api/admin/security/sessions/revoke-all — incident response: sign
// EVERY account out everywhere (including this session).
r.post('/sessions/revoke-all', (req, res) => {
  const db = getDb();
  const info = db.prepare('DELETE FROM sessions').run();
  logSecurity(req.user.id, req.user.email, 'revoke_all_sessions', clientIp(req),
    `Signed out every session (${Number(info?.changes ?? 0)})`, req.headers['user-agent']);
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  return res.json({ ok: true, revoked: Number(info?.changes ?? 0) });
});

// POST /api/admin/security/sessions/:sid/revoke — revoke one session by its
// short id (the hash prefix; the token itself is never exposed).
r.post('/sessions/:sid/revoke', (req, res) => {
  const sid = String(req.params.sid || '').toLowerCase();
  if (!SID_RE.test(sid)) return res.status(400).json({ error: 'Invalid session id.' });
  const db = getDb();
  const row = db.prepare(
    `SELECT s.token_hash, u.email FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE substr(s.token_hash,1,16)=?`
  ).get(sid);
  if (!row) return res.status(404).json({ error: 'That session has already ended.' });
  db.prepare('DELETE FROM sessions WHERE substr(token_hash,1,16)=?').run(sid);
  logSecurity(req.user.id, req.user.email, 'revoke_session', clientIp(req),
    `Revoked session of ${row.email} (${sid})`, req.headers['user-agent']);
  if (sessionId(req.cookies?.[SESSION_COOKIE]) === sid) {
    res.clearCookie(SESSION_COOKIE, { path: '/' });
  }
  return res.json({ ok: true });
});

// POST /api/admin/security/ip-bans — block a network address. minutes=0 means
// until an admin removes it. A banned address loses its sessions at once.
r.post('/ip-bans', (req, res) => {
  const raw = String(req.body?.ip || '').trim();
  const ip = normalizeIp(raw);
  if (!ip || !/^[0-9a-f:.]{3,64}$/.test(ip)) {
    return res.status(400).json({ error: 'Enter a valid IP address, for example 203.0.113.9.' });
  }
  if (ip === requestIp(req)) {
    return res.status(400).json({ error: 'That is the address you are using now. Banning it would lock you out.' });
  }
  const minutes = Math.max(0, Math.min(60 * 24 * 365, parseInt(req.body?.minutes || '0', 10) || 0));
  const reason = String(req.body?.reason || '').slice(0, 300);
  const out = banIp(getDb(), ip, { minutes, reason: reason || 'Blocked by an admin.', by: req.user.email });
  logSecurity(req.user.id, req.user.email, 'admin_ip_banned', clientIp(req),
    `Blocked ${ip}${minutes ? ` for ${minutes} minutes` : ' until removed'} — ${reason || 'no reason given'}; ${out.sessions_revoked} session(s) ended`, req.headers['user-agent']);
  return res.json({ ok: true, ...out });
});

// DELETE /api/admin/security/ip-bans/:ip — remove a block.
r.delete('/ip-bans/:ip', (req, res) => {
  const ip = normalizeIp(req.params.ip);
  const removed = unbanIp(getDb(), ip);
  if (!removed) return res.status(404).json({ error: 'That address is not blocked.' });
  logSecurity(req.user.id, req.user.email, 'admin_ip_unbanned', clientIp(req),
    `Unblocked ${ip}`, req.headers['user-agent']);
  return res.json({ ok: true });
});

export default r;
