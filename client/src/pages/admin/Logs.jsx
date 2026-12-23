import { useEffect, useState } from 'react';
import { get } from '../../api.js';
import { Empty } from '../../ui.jsx';

const KIND = {
  login: ['Sign in', 'var(--success)'],
  admin_login: ['Admin sign in', 'var(--success)'],
  admin_logout: ['Admin sign out', 'var(--faint)'],
  logout: ['Sign out', 'var(--faint)'],
  register: ['Registered', 'var(--info)'],
  failed_login: ['Failed login', 'var(--danger)'],
  failed_admin_login: ['Failed admin login', 'var(--danger)'],
  blocked_admin_login: ['Blocked admin login', 'var(--danger)'],
  blocked_banned_login: ['Banned user login', 'var(--danger)'],
  ban: ['Ban', 'var(--danger)'],
  unban: ['Unban', 'var(--success)'],
  add_no_profit: ['Add no-profit', 'var(--warn)'],
  remove_no_profit: ['Remove no-profit', 'var(--faint)'],
  edit_service: ['Edit service', 'var(--info)'],
  global_markup: ['Global markup', 'var(--info)'],
  add_provider: ['Add provider', 'var(--info)'],
  edit_provider: ['Edit provider', 'var(--info)'],
  delete_provider: ['Delete provider', 'var(--danger)'],
  sync_services: ['Sync services', 'var(--info)'],
  cancel_order: ['Cancel order', 'var(--danger)'],
  refill_order: ['Refill order', 'var(--warn)'],
  create_coupon: ['Create coupon', 'var(--info)'],
  edit_coupon: ['Edit coupon', 'var(--info)'],
  manual_confirm_deposit: ['Manual deposit confirm', 'var(--success)'],
  verify_inr_deposit: ['Verify INR deposit', 'var(--success)'],
  deny_inr_deposit: ['Deny INR deposit', 'var(--danger)'],
  dismiss_deposit: ['Dismiss deposit', 'var(--danger)'],
  update_settings: ['Update settings', 'var(--warn)'],
  failed_admin_totp: ['Wrong 2FA code', 'var(--danger)'],
  admin_login_rate_limited: ['Admin login rate limited', 'var(--warn)'],
  admin_totp_misconfigured: ['Admin 2FA misconfigured', 'var(--danger)'],
  admin_disabled_insecure_credentials: ['Unsafe admin disabled', 'var(--danger)'],
  demo_account_disabled: ['Demo account disabled', 'var(--warn)'],
  revoke_session: ['Session revoked', 'var(--warn)'],
  revoke_all_sessions: ['All sessions revoked', 'var(--danger)'],
  password_change: ['Password changed', 'var(--info)'],
  failed_password_change: ['Failed password change', 'var(--danger)'],
};

export default function AdminLogs() {
  const [logs, setLogs] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    let alive = true;
    get('/api/admin/logs?limit=200')
      .then((d) => { if (alive) { setLogs(d.logs || []); setErr(''); } })
      .catch((x) => { if (alive) setErr(x.message || 'Could not load the audit log.'); })
      .finally(() => { if (alive) setLoaded(true); });
    return () => { alive = false; };
  }, []);

  return (
    <>
      <h1 className="page-title">Audit Logs</h1>
      <p className="page-sub">Security events with IST timestamps and client IPs.</p>
      {err && <div className="field-error" style={{ marginBottom: 12 }}>{err}</div>}

      {!loaded ? (
        <div className="card"><div className="faint">Loading audit log…</div></div>
      ) : logs.length === 0 ? (
        <div className="card"><Empty icon="shield" text="No logged events yet." /></div>
      ) : (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table>
              <thead><tr><th>Event</th><th>Email</th><th>IP</th><th>Detail</th><th>When (IST)</th></tr></thead>
              <tbody>
                {logs.map((l) => {
                  const [label, color] = KIND[l.action] || [l.action, 'var(--faint)'];
                  return (
                    <tr key={l.id}>
                      <td><span className="dot" style={{ background: color, marginRight: 8 }} />{label}</td>
                      <td className="mono" style={{ fontSize: '0.85rem' }}>{l.email || '—'}</td>
                      <td><code className="code">{l.ip || '—'}</code></td>
                      <td className="faint" style={{ maxWidth: 280, wordBreak: 'break-word' }}>{l.detail || '—'}</td>
                      <td className="faint">{l.created_ist}</td>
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