import { useEffect, useState } from 'react';
import { get, post } from '../../api.js';

// "Clear Dashboard Data": restarts the statistics only (profit, spending, deposits and
// order counts). It never deletes or changes orders, users, wallets or deposits, and
// "Show full history" brings the old numbers back.
export default function ClearStats() {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [resetAt, setResetAt] = useState(null);
  const load = () => get('/api/admin/dashboard/stats-status').then((d) => setResetAt(d.statsResetAt || null)).catch(() => {});
  useEffect(() => { load(); }, []);

  const run = async (path, body, okMsg) => {
    setBusy(true); setMsg('');
    try { await post(path, body); setConfirming(false); setMsg(okMsg); load(); }
    catch (x) { setMsg(x.message || 'Could not update the dashboard.'); }
    finally { setBusy(false); }
  };

  return (
    <div className="card" style={{ maxWidth: 560, marginTop: 16 }}>
      <div style={{ fontWeight: 600, marginBottom: 8 }}>Dashboard data</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', justifyContent: 'space-between' }}>
        <div className="faint" style={{ fontSize: '0.85rem', flex: '1 1 260px', minWidth: 0, overflowWrap: 'anywhere' }}>
          {resetAt
            ? `Statistics are counted from ${new Date(resetAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST. Older orders, users and wallets are untouched.`
            : 'Clear Dashboard Data restarts profit, spending and other statistics. No orders, users or wallets are changed.'}
        </div>
        {!confirming && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-danger" onClick={() => { setConfirming(true); setMsg(''); }}>Clear Dashboard Data</button>
            {resetAt && (
              <button type="button" className="btn btn-ghost" disabled={busy}
                onClick={() => run('/api/admin/dashboard/restore-stats', {}, 'Showing the full history again.')}>Show full history</button>
            )}
          </div>
        )}
      </div>
      {confirming && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: '0.9rem', marginBottom: 10, overflowWrap: 'anywhere' }}>
            Reset the dashboard numbers to zero? Only the statistics restart. Orders, users, wallets and deposits are not deleted or changed, and you can show the full history again later.
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-danger" disabled={busy}
              onClick={() => run('/api/admin/dashboard/reset-stats', { confirm: true }, 'Dashboard statistics cleared.')}>
              {busy ? 'Clearing…' : 'Yes, clear statistics'}
            </button>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
          </div>
        </div>
      )}
      {msg && <div className="faint" role="status" style={{ marginTop: 10, fontSize: '0.85rem' }}>{msg}</div>}
    </div>
  );
}

