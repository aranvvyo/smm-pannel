import { useCallback, useEffect, useState } from 'react';
import { get, post, del } from '../../api.js';
import { useToast, Empty } from '../../ui.jsx';

const ACTION_LABEL = {
  admin_login: ['Admin sign in', 'var(--success)'],
  admin_logout: ['Admin sign out', 'var(--faint)'],
  failed_admin_login: ['Failed admin sign in', 'var(--danger)'],
  blocked_admin_login: ['Blocked admin sign in', 'var(--danger)'],
  failed_admin_totp: ['Wrong 2FA code', 'var(--danger)'],
  admin_login_rate_limited: ['Rate limited', 'var(--warn)'],
  admin_totp_misconfigured: ['2FA misconfigured', 'var(--danger)'],
  admin_disabled_insecure_credentials: ['Unsafe admin disabled', 'var(--danger)'],
  demo_account_disabled: ['Demo account disabled', 'var(--warn)'],
  revoke_session: ['Session revoked', 'var(--warn)'],
  revoke_all_sessions: ['All sessions revoked', 'var(--danger)'],
  password_change: ['Password changed', 'var(--info)'],
  failed_password_change: ['Failed password change', 'var(--danger)'],
  admin_login_new_ip: ['Sign-in from a new address', 'var(--warn)'],
  admin_ip_blocked: ['Blocked address refused', 'var(--danger)'],
  admin_ip_banned: ['IP address blocked', 'var(--danger)'],
  admin_ip_unbanned: ['IP address unblocked', 'var(--info)'],
  admin_api_blocked_ip: ['Admin API refused (blocked address)', 'var(--danger)'],
};

// Admin → Security. Read-only view of sessions and sign-in history, plus the
// two containment actions that need no data change: revoke a session, or
// sign every account out everywhere.
export default function AdminSecurity() {
  const toast = useToast();
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [ban, setBan] = useState({ ip: '', minutes: '1440', reason: '' });

  const load = useCallback(async () => {
    try {
      const data = await get('/api/admin/security');
      setD(data);
      setErr('');
    } catch (e) {
      setErr(e.message || 'Could not load security data.');
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const act = async (path, question) => {
    if (!window.confirm(question)) return;
    setBusy(path);
    try {
      const res = await post(path, {});
      toast(path.endsWith('revoke-all')
        ? 'Every session was revoked. Sign in again.'
        : `Session revoked${res.revoked ? ` (${res.revoked})` : ''}.`, 'success');
      if (path.endsWith('revoke-all')) {
        window.location.href = '/admin/login';
        return;
      }
      await load();
    } catch (e) {
      toast(e.message || 'Could not revoke the session.', 'error');
    } finally {
      setBusy('');
    }
  };

  const addBan = async (e) => {
    e.preventDefault();
    if (!ban.ip.trim()) return toast('Enter an IP address.', 'error');
    if (!window.confirm(`Block ${ban.ip.trim()} from the admin panel?`)) return;
    setBusy('ban');
    try {
      await post('/api/admin/security/ip-bans', {
        ip: ban.ip.trim(), minutes: Number(ban.minutes) || 0, reason: ban.reason.trim(),
      });
      toast('Address blocked.', 'success');
      setBan({ ip: '', minutes: '1440', reason: '' });
      await load();
    } catch (e2) {
      toast(e2.message || 'Could not block that address.', 'error');
    } finally { setBusy(''); }
  };

  const removeBan = async (ip) => {
    if (!window.confirm(`Unblock ${ip}?`)) return;
    setBusy(ip);
    try {
      await del(`/api/admin/security/ip-bans/${encodeURIComponent(ip)}`);
      toast('Address unblocked.', 'success');
      await load();
    } catch (e2) {
      toast(e2.message || 'Could not unblock that address.', 'error');
    } finally { setBusy(''); }
  };

  if (err) return (<><h1 className="page-title">Security</h1><div className="field-error">{err}</div></>);
  if (!d) return (<><h1 className="page-title">Security</h1><div className="card"><div className="faint">Loading security data…</div></div></>);

  const active = d.sessions.filter((s) => !s.expired);
  const failures = d.alerts.reduce((n, a) => n + a.attempts, 0);

  return (
    <>
      <h1 className="page-title">Security</h1>
      <p className="page-sub">Admin sign-ins, live sessions and suspicious activity. Passwords and tokens are never shown.</p>

      <div className="grid grid-4" style={{ marginBottom: 20 }}>
        <div className="card stat-tile">
          <div className="card-label">Two-factor sign-in</div>
          <div className="stat-n" style={{ fontSize: 22 }}>{d.totp_enabled ? 'On' : 'Off'}</div>
          <div className="stat-d">{d.totp_enabled ? 'An authenticator code is required.' : 'Set ADMIN_TOTP_SECRET on the host to turn it on.'}</div>
        </div>
        <div className="card stat-tile">
          <div className="card-label">Live sessions</div>
          <div className="stat-n" style={{ fontSize: 22 }}>{active.length}</div>
          <div className="stat-d">A session ends after {d.session_hours} hours.</div>
        </div>
        <div className="card stat-tile">
          <div className="card-label">Failed admin sign-ins (24h)</div>
          <div className="stat-n" style={{ fontSize: 22 }}>{failures}</div>
          <div className="stat-d">{d.alerts.length ? `${d.alerts.length} alert(s) below.` : 'Nothing suspicious.'}</div>
        </div>
        <div className="card stat-tile">
          <div className="card-label">Test-credential guard</div>
          <div className="stat-n" style={{ fontSize: 22 }}>{d.placeholder_guard ? 'On' : 'Off'}</div>
          <div className="stat-d">{d.placeholder_guard ? 'Placeholder admin emails and weak test passwords are refused.' : 'Only active when NODE_ENV=production.'}</div>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 20 }}>
        <h2 className="card-title">Admin network</h2>
        <p className="faint" style={{ fontSize: '0.85rem', marginTop: 0 }}>
          Your address now: <code className="code">{d.your_ip || 'unknown'}</code>
          {d.you_are_allowed ? ' — allowed.' : ' — NOT allowed.'}
        </p>
        <p className="faint" style={{ fontSize: '0.85rem' }}>
          Address allowlist:{' '}
          {d.ip_allowlist_on
            ? <b>{d.ip_allowlist.join(', ')}</b>
            : 'off — any address may try the admin sign-in.'}
          {' '}Set <code className="code">ADMIN_IP_ALLOWLIST</code> on the host to restrict admin access to your own address.
          {' '}An address is blocked automatically after {d.auto_ban.max_failures} failed admin sign-ins in {d.auto_ban.window_minutes} minutes, for {d.auto_ban.ban_hours} hours.
        </p>

        <form onSubmit={addBan} className="flex" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', marginTop: 12 }}>
          <label className="field" style={{ margin: 0 }}>
            <span>IP address</span>
            <input className="input" value={ban.ip} placeholder="203.0.113.9"
              onChange={(e) => setBan({ ...ban, ip: e.target.value })} />
          </label>
          <label className="field" style={{ margin: 0 }}>
            <span>Minutes (0 = permanent)</span>
            <input className="input" type="number" min="0" value={ban.minutes}
              onChange={(e) => setBan({ ...ban, minutes: e.target.value })} />
          </label>
          <label className="field" style={{ margin: 0, flex: 1, minWidth: 180 }}>
            <span>Reason</span>
            <input className="input" value={ban.reason} placeholder="Suspicious sign-in attempts"
              onChange={(e) => setBan({ ...ban, reason: e.target.value })} />
          </label>
          <button className="btn btn-danger btn-sm" type="submit" disabled={busy === 'ban'}>Block address</button>
        </form>

        {d.banned_ips.length > 0 && (
          <div className="table-wrap" style={{ marginTop: 14 }}>
            <table>
              <thead><tr><th>Blocked address</th><th>Reason</th><th>By</th><th>Until (IST)</th><th /></tr></thead>
              <tbody>
                {d.banned_ips.map((b) => (
                  <tr key={b.ip}>
                    <td><code className="code">{b.ip}</code></td>
                    <td className="faint">{b.reason || '—'}</td>
                    <td className="faint">{b.created_by || '—'}</td>
                    <td className="faint">{b.expires_ist || 'Permanent'}</td>
                    <td>
                      <button className="btn btn-ghost btn-sm" disabled={busy === b.ip}
                        onClick={() => removeBan(b.ip)}>Unblock</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {d.alerts.length > 0 && (
        <div className="card" style={{ marginBottom: 20 }}>
          <h2 className="card-title">Suspicious activity</h2>
          <div className="stack" style={{ gap: 8 }}>
            {d.alerts.map((a, i) => (
              <div key={`${a.kind}-${i}`} className="flex between" style={{ gap: 12, flexWrap: 'wrap' }}>
                <span>
                  <span className="dot" style={{ background: 'var(--danger)', marginRight: 8 }} />
                  {a.label}
                  {a.succeeded_after && <b style={{ color: 'var(--danger)' }}> — a sign-in SUCCEEDED from this address afterwards</b>}
                </span>
                <span className="faint">{a.last_ist}</span>
              </div>
            ))}
          </div>
          <p className="faint" style={{ fontSize: '0.8rem', marginTop: 10 }}>
            If you do not recognise an address above, change the admin password on the host, turn on two-factor
            authentication, then use “Revoke every session”.
          </p>
        </div>
      )}

      <div className="flex between" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
        <h2 className="card-title" style={{ margin: 0 }}>Live sessions</h2>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-outline btn-sm" disabled={!!busy}
            onClick={() => act('/api/admin/security/sessions/revoke-others', 'Sign out your other sessions? This one stays open.')}>
            Sign out my other sessions
          </button>
          <button className="btn btn-danger btn-sm" disabled={!!busy}
            onClick={() => act('/api/admin/security/sessions/revoke-all', 'Sign EVERY account out everywhere, including this one? You must sign in again.')}>
            Revoke every session
          </button>
        </div>
      </div>

      {d.sessions.length === 0 ? (
        <div className="card"><Empty icon="shield" text="No stored sessions." /></div>
      ) : (
        <div className="card" style={{ padding: 0, overflow: 'hidden', marginBottom: 20 }}>
          <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table>
              <thead><tr><th>Account</th><th>Device</th><th>IP</th><th>Started (IST)</th><th>Expires (IST)</th><th>State</th><th /></tr></thead>
              <tbody>
                {d.sessions.map((s) => (
                  <tr key={s.sid}>
                    <td className="mono" style={{ fontSize: '0.85rem' }}>{s.email}{s.current && <span className="badge badge-b" style={{ marginLeft: 8 }}>This one</span>}</td>
                    <td>{s.device}</td>
                    <td><code className="code">{s.ip || '—'}</code></td>
                    <td className="faint">{s.created_ist}</td>
                    <td className="faint">{s.expires_ist}</td>
                    <td>{s.expired ? <span className="badge">Expired</span> : <span className="badge badge-success">Active</span>}</td>
                    <td>
                      <button className="btn btn-ghost btn-sm" disabled={!!busy}
                        onClick={() => act(`/api/admin/security/sessions/${s.sid}/revoke`, `Revoke the session for ${s.email}?`)}>
                        Revoke
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <h2 className="card-title">Admin accounts</h2>
      <div className="card" style={{ padding: 0, overflow: 'hidden', marginBottom: 20 }}>
        <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
          <table>
            <thead><tr><th>Email</th><th>Role</th><th>Status</th><th>In config</th><th>Last sign in (IST)</th><th>Sessions</th></tr></thead>
            <tbody>
              {d.admins.length === 0 ? (
                <tr><td colSpan={6} className="faint">No admin account found.</td></tr>
              ) : d.admins.map((a) => (
                <tr key={a.id}>
                  <td className="mono" style={{ fontSize: '0.85rem' }}>{a.email}</td>
                  <td>{a.role}</td>
                  <td>{a.status}</td>
                  <td>{a.configured ? 'Yes' : 'No — cannot sign in'}</td>
                  <td className="faint">{a.last_login_ist || '—'}</td>
                  <td>{a.active_sessions}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <h2 className="card-title">Recent security events</h2>
      {d.events.length === 0 ? (
        <div className="card"><Empty icon="shield" text="No admin security events yet." /></div>
      ) : (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table>
              <thead><tr><th>Event</th><th>Email</th><th>IP</th><th>Detail</th><th>When (IST)</th></tr></thead>
              <tbody>
                {d.events.map((e) => {
                  const [label, color] = ACTION_LABEL[e.action] || [e.action, 'var(--faint)'];
                  return (
                    <tr key={e.id}>
                      <td><span className="dot" style={{ background: color, marginRight: 8 }} />{label}</td>
                      <td className="mono" style={{ fontSize: '0.85rem' }}>{e.email || '—'}</td>
                      <td><code className="code">{e.ip || '—'}</code></td>
                      <td className="faint" style={{ maxWidth: 280, wordBreak: 'break-word' }}>{e.detail || '—'}</td>
                      <td className="faint">{e.created_ist}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}
