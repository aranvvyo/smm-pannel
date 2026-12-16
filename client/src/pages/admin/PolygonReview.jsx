import { useEffect, useState } from 'react';
import { get, post } from '../../api.js';
import { useToast, fmtInr, timeAgo } from '../../ui.jsx';

// Polygon USDT proofs that could not be matched automatically wait here for an admin.
export default function PolygonReview() {
  const toast = useToast();
  const [rows, setRows] = useState(null);
  const [amt, setAmt] = useState({});
  const [busy, setBusy] = useState(null);
  const load = () => get('/api/admin/deposits/polygon').then((d) => setRows(d.deposits)).catch(() => setRows([]));
  useEffect(() => { load(); }, []);
  const act = async (id, kind) => {
    if (busy) return;
    setBusy(id);
    try {
      await post(`/api/admin/deposits/polygon/${id}/${kind}`, kind === 'approve' ? { usdt: amt[id] } : {});
      toast(kind === 'approve' ? 'Approved and credited.' : 'Rejected.', 'success'); load();
    } catch (x) { toast(x.message, 'error'); } finally { setBusy(null); }
  };
  if (!rows || rows.length === 0) return null;
  const pending = rows.filter((r) => r.status === 'review');
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <b>USDT (Polygon) proofs</b>
      <div className="faint" style={{ fontSize: '0.85rem', margin: '4px 0 10px' }}>
        {pending.length} waiting for review. Check the payment on polygonscan or in Cwallet before approving. Approving credits the wallet once.
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Customer</th><th>Proof</th><th>Why review</th><th>USDT</th><th>Status</th><th /></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>{r.email}<div className="faint">{timeAgo(r.created_at)}</div></td>
                <td style={{ maxWidth: 240, overflowWrap: 'anywhere' }}>{String(r.proof_input).startsWith('http') ? <a href={r.proof_input} target="_blank" rel="noopener noreferrer">{r.proof_input}</a> : r.proof_input}</td>
                <td>{r.reason || ''}</td>
                <td>{r.status === 'review'
                  ? <input className="input" style={{ width: 100 }} type="number" min="1" step="0.000001" placeholder={r.usdt_micro ? String(r.usdt_micro / 1e6) : 'amount'} value={amt[r.id] ?? ''} onChange={(e) => setAmt({ ...amt, [r.id]: e.target.value })} aria-label="Verified USDT amount" />
                  : (r.usdt_micro ? (r.usdt_micro / 1e6).toFixed(2) : '')}</td>
                <td>{r.status}{r.credit_inr ? ` · ${fmtInr(r.credit_inr)}` : ''}</td>
                <td>{r.status === 'review' && (
                  <div className="flex" style={{ gap: 6 }}>
                    <button className="btn btn-primary btn-sm" disabled={busy === r.id} onClick={() => act(r.id, 'approve')}>Approve</button>
                    <button className="btn btn-ghost btn-sm" disabled={busy === r.id} onClick={() => act(r.id, 'reject')}>Reject</button>
                  </div>
                )}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
