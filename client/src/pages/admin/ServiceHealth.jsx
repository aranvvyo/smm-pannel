import { useEffect, useState } from 'react';
import { get, post } from '../../api.js';
import { useToast } from '../../ui.jsx';

const rupees = (paise) => `₹${(Number(paise || 0) / 100).toFixed(2)}`;
const when = (ms) => (ms ? new Date(Number(ms)).toLocaleString('en-IN') : '—');

const CARD = {
  border: '1px solid var(--border)',
  borderRadius: 12,
  padding: 14,
  marginBottom: 12,
  background: 'var(--surface)',
  color: 'var(--text)',
  maxWidth: '100%',
  overflowWrap: 'anywhere',
};
const MUTED = { color: 'var(--faint)' };
const PANEL = {
  marginTop: 12,
  padding: 12,
  borderRadius: 10,
  border: '1px solid var(--border)',
  background: 'var(--bg-elev)',
};
const GRID = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 };

function History({ id }) {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    get(`/api/admin/service-health/${id}`)
      .then(setData)
      .catch((e) => setError(e.message || 'Could not load the history.'));
  }, [id]);

  if (error) return <div style={{ ...PANEL, color: 'var(--warn)' }}>{error}</div>;
  if (!data) return <div style={PANEL}>Loading history…</div>;

  return (
    <div style={PANEL}>
      <div style={GRID}>
        <div><span style={MUTED}>Failures</span><div><b>{data.failure_count}</b> of {data.finals} final orders</div></div>
        <div><span style={MUTED}>Last failure</span><div>{when(data.last_failure_at)}</div></div>
        <div><span style={MUTED}>Counting since</span><div>{when(data.since)}</div></div>
        <div><span style={MUTED}>Selling rate</span><div>₹{Number(data.admin_rate || 0)} / 1000</div></div>
      </div>

      <div style={{ fontWeight: 700, margin: '12px 0 6px' }}>Cancelled or failed orders</div>
      {data.failed_orders.length === 0 && <div style={MUTED}>No failed order in the review window.</div>}
      {data.failed_orders.length > 0 && (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={MUTED}>
                <th style={{ textAlign: 'left', padding: 4 }}>Order</th>
                <th style={{ textAlign: 'left', padding: 4 }}>Status</th>
                <th style={{ textAlign: 'right', padding: 4 }}>Qty</th>
                <th style={{ textAlign: 'right', padding: 4 }}>Paid</th>
                <th style={{ textAlign: 'left', padding: 4 }}>When</th>
              </tr>
            </thead>
            <tbody>
              {data.failed_orders.map((o) => (
                <tr key={o.order_ref}>
                  <td style={{ padding: 4 }}>{o.order_ref}</td>
                  <td style={{ padding: 4 }}>{o.status}</td>
                  <td style={{ padding: 4, textAlign: 'right' }}>{o.quantity}</td>
                  <td style={{ padding: 4, textAlign: 'right' }}>{rupees(o.price_inr)}</td>
                  <td style={{ padding: 4 }}>{when(o.updated_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div style={{ fontWeight: 700, margin: '12px 0 6px' }}>Health changes</div>
      {data.events.length === 0 && <div style={MUTED}>No change recorded yet.</div>}
      {data.events.map((e, i) => (
        <div key={i} style={{ fontSize: 13, padding: '3px 0' }}>
          <b>{e.kind}</b> · {when(e.created_at)} · {e.actor || 'system'}
          {e.detail ? <span style={MUTED}> — {e.detail}</span> : null}
        </div>
      ))}
    </div>
  );
}

export default function ServiceHealth() {
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [openId, setOpenId] = useState(null);
  const [busyId, setBusyId] = useState(null);

  const load = async () => {
    try {
      const out = await get('/api/admin/service-health');
      setRows(out.services || []);
    } catch (e) { toast(e.message || 'Could not load service health.', 'error'); }
    finally { setLoaded(true); }
  };

  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const restore = async (s) => {
    if (!window.confirm(`Put "${s.name}" back in the live catalog? Old failures stop counting, but they stay in the history.`)) return;
    setBusyId(s.id);
    try {
      await post(`/api/admin/service-health/${s.id}/restore`, {});
      toast('Service restored to the catalog.', 'success');
      await load();
    } catch (e) { toast(e.message || 'Could not restore the service.', 'error'); }
    finally { setBusyId(null); }
  };

  const paused = rows.filter((s) => s.health_state === 'paused');
  const quarantined = rows.filter((s) => s.health_state === 'quarantined');

  const group = (title, note, list) => (
    <section style={{ marginBottom: 20, marginTop: 18 }}>
      <h3 style={{ margin: '0 0 4px' }}>{title} <span style={MUTED}>({list.length})</span></h3>
      <p style={{ ...MUTED, marginTop: 0, fontSize: 13 }}>{note}</p>
      {list.length === 0 && <div style={MUTED}>Nothing here.</div>}
      {list.map((s) => (
        <div key={s.id} style={CARD}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <strong>{s.name}</strong>
            <span className="badge badge-danger" style={{ textTransform: 'capitalize' }}>{s.health_state}</span>
          </div>
          <div style={{ fontSize: 14, lineHeight: 1.6, marginTop: 6 }}>
            <div>{s.category_name || 'Uncategorized'} · {s.provider_name || 'provider removed'} · Service #{s.provider_service_id ?? '—'}</div>
            <div style={MUTED}>Our service ID {s.id} · {s.failures} failed of {s.finals} final orders · since {when(s.since)}</div>
            <div>{s.health_reason}</div>
            <div style={MUTED}>State changed {when(s.health_changed_at)} · last failure {when(s.last_failure_at)}</div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
            <button className="btn btn-ghost btn-sm" onClick={() => setOpenId(openId === s.id ? null : s.id)}>
              {openId === s.id ? 'Hide history' : 'Inspect history'}
            </button>
            <button className="btn btn-sm" disabled={busyId === s.id} onClick={() => restore(s)}>
              {busyId === s.id ? 'Restoring…' : 'Restore to catalog'}
            </button>
          </div>
          {openId === s.id && <History id={s.id} />}
        </div>
      ))}
    </section>
  );

  return (
    <div style={{ padding: 16, maxWidth: 900, margin: '0 auto', fontSize: 15, color: 'var(--text)' }}>
      <h2 style={{ marginTop: 0 }}>Service health</h2>
      <p style={{ ...MUTED, marginTop: 0 }}>
        When a supplier keeps cancelling or failing orders, we take that service out of the catalog
        automatically. Check the history here, then put the service back when you are sure it is stable.
        Customers are refunded automatically when the supplier cancels an order.
      </p>
      {!loaded && <div style={MUTED}>Loading…</div>}
      {loaded && group('Paused', 'Taken out of ordering after 3 or more supplier failures in 30 days.', paused)}
      {loaded && group('Removed as unstable', '5 or more failures in 30 days, or half of the recent orders failed.', quarantined)}
    </div>
  );
}
