import { Router } from 'express';
import { getDb } from '../db.js';
import { config } from '../config.js';
import {
  requireAdmin, logSecurity, clientIp, currentSessionId, sessionId, SESSION_COOKIE,
} from '../middleware/auth.js';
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

  return res.json({
    totp_enabled: Boolean(config.adminTotpSecret),
    placeholder_guard: process.env.NODE_ENV === 'production',
    session_hours: Math.round(config.sessionTtlMs / 3600000),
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

export default r;
