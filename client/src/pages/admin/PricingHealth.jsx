import { useEffect, useState } from 'react';
import { get } from '../../api.js';
import { useToast } from '../../ui.jsx';

// Read-only pricing health. Shows every active service that customers cannot
// order right now, and the recent pricing history. Nothing on this page edits a price.
const REASON_LABEL = {
  BELOW_MINIMUM: 'Below minimum markup',
  COST_MISSING: 'Supplier cost unknown',
  COST_STALE: 'Supplier cost not refreshed',
};
const money = (v) => (v === null || v === undefined ? '—' : `₹${Number(v).toFixed(4).replace(/\.?0+$/, '')}`);
const when = (ms) => (ms ? new Date(Number(ms)).toLocaleString() : '—');

export default function PricingHealth() {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      setData(await get('/api/admin/pricing'));
    } catch (e) {
      toast(e.message || 'Could not load pricing health.', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  return (
    <div style={{ maxWidth: 1000, margin: '0 auto' }}>
      <h1 className="page-title">Pricing health</h1>
      <p className="page-sub">
        Services customers cannot order right now, and why. A service is blocked when its supplier cost is unknown or stale,
        or when its selling price is below the minimum markup over the supplier cost.
      </p>
      <button className="btn btn-outline btn-sm" disabled={loading} onClick={load}>{loading ? 'Loading…' : 'Refresh'}</button>

      {data && (
        <>
          <div className="card mt" style={{ padding: '14px 16px' }}>
            <div className="flex wrap" style={{ gap: '8px 22px', fontSize: '0.9rem' }}>
              <span className="muted">Active services: <b style={{ color: 'var(--text)' }}>{data.summary.active_services}</b></span>
              <span className="muted">Blocked: <b style={{ color: 'var(--text)' }}>{data.summary.blocked}</b></span>
              <span className="muted">Below minimum: <b style={{ color: 'var(--text)' }}>{data.summary.below_minimum}</b></span>
              <span className="muted">Cost missing or stale: <b style={{ color: 'var(--text)' }}>{data.summary.cost_missing_or_stale}</b></span>
              <span className="muted">Minimum markup: <b style={{ color: 'var(--text)' }}>{data.min_markup_percent}%</b></span>
              <span className="muted">Mode: <b style={{ color: 'var(--text)' }}>{data.mode === 'enforce' ? 'Enforce (below-minimum services hidden and refused)' : 'Observe (existing prices unchanged; new writes checked)'}</b></span>
            </div>
          </div>

          <h2 className="section-title" style={{ fontSize: '1.15rem', marginTop: 26 }}>Blocked services</h2>
          {data.blocked.length === 0 ? (
            <p style={{ color: 'var(--success)' }}>No blocked services. Every active service meets the minimum markup.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Service</th>
                    <th>Selling rate</th>
                    <th>Supplier cost (INR)</th>
                    <th>Cost checked</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {data.blocked.map((s) => (
                    <tr key={s.id}>
                      <td className="mono">{s.id}</td>
                      <td>{s.name}</td>
                      <td>{money(s.admin_rate)}</td>
                      <td>{money(s.cost_inr)}</td>
                      <td className="faint">{when(s.cost_checked_at)}</td>
                      <td>{REASON_LABEL[s.code] || s.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h2 className="section-title" style={{ fontSize: '1.15rem', marginTop: 26 }}>Recent pricing events</h2>
          {data.events.length === 0 ? (
            <p className="muted">No pricing events yet.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Kind</th>
                    <th>Service</th>
                    <th>Actor</th>
                    <th>Cost</th>
                    <th>Sell</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {data.events.map((e) => (
                    <tr key={e.id}>
                      <td className="faint">{when(e.created_at)}</td>
                      <td>{e.kind}</td>
                      <td>{e.service_id ?? '—'}</td>
                      <td>{e.actor || '—'}</td>
                      <td>{money(e.old_cost_inr)} → {money(e.new_cost_inr)}</td>
                      <td>{money(e.old_sell_inr)} → {money(e.new_sell_inr)}</td>
                      <td>{e.detail || ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
