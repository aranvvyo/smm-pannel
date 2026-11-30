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
    <div style={{ padding: 16, maxWidth: 1000, margin: '0 auto', fontSize: 15 }}>
      <h2 style={{ marginTop: 0 }}>Pricing health</h2>
      <p style={{ color: '#555', marginTop: 0 }}>
        Services customers cannot order right now, and why. A service is blocked when its supplier cost is unknown or stale,
        or when its selling price is below the minimum markup over the supplier cost.
      </p>
      <button className="btn btn-sm" disabled={loading} onClick={load}>{loading ? 'Loading…' : 'Refresh'}</button>

      {data && (
        <>
          <div style={{ marginTop: 14, display: 'flex', gap: 16, flexWrap: 'wrap' }}>
            <span>Active services: <b>{data.summary.active_services}</b></span>
            <span>Blocked: <b>{data.summary.blocked}</b></span>
            <span>Below minimum: <b>{data.summary.below_minimum}</b></span>
            <span>Cost missing or stale: <b>{data.summary.cost_missing_or_stale}</b></span>
            <span>Minimum markup: <b>{data.min_markup_percent}%</b></span>
            <span>Mode: <b>{data.mode === 'enforce' ? 'Enforce (below-minimum services hidden and refused)' : 'Observe (existing prices unchanged; new writes checked)'}</b></span>
          </div>

          <h3>Blocked services</h3>
          {data.blocked.length === 0 ? (
            <p style={{ color: '#2e7d32' }}>No blocked services. Every active service meets the minimum markup.</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                <thead>
                  <tr style={{ textAlign: 'left', borderBottom: '1px solid #ccc' }}>
                    <th style={{ padding: 6 }}>ID</th>
                    <th style={{ padding: 6 }}>Service</th>
                    <th style={{ padding: 6 }}>Selling rate</th>
                    <th style={{ padding: 6 }}>Supplier cost (INR)</th>
                    <th style={{ padding: 6 }}>Cost checked</th>
                    <th style={{ padding: 6 }}>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {data.blocked.map((s) => (
                    <tr key={s.id} style={{ borderBottom: '1px solid #eee' }}>
                      <td style={{ padding: 6 }}>{s.id}</td>
                      <td style={{ padding: 6 }}>{s.name}</td>
                      <td style={{ padding: 6 }}>{money(s.admin_rate)}</td>
                      <td style={{ padding: 6 }}>{money(s.cost_inr)}</td>
                      <td style={{ padding: 6 }}>{when(s.cost_checked_at)}</td>
                      <td style={{ padding: 6 }}>{REASON_LABEL[s.code] || s.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h3>Recent pricing events</h3>
          {data.events.length === 0 ? (
            <p style={{ color: '#555' }}>No pricing events yet.</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ textAlign: 'left', borderBottom: '1px solid #ccc' }}>
                    <th style={{ padding: 6 }}>When</th>
                    <th style={{ padding: 6 }}>Kind</th>
                    <th style={{ padding: 6 }}>Service</th>
                    <th style={{ padding: 6 }}>Actor</th>
                    <th style={{ padding: 6 }}>Cost</th>
                    <th style={{ padding: 6 }}>Sell</th>
                    <th style={{ padding: 6 }}>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {data.events.map((e) => (
                    <tr key={e.id} style={{ borderBottom: '1px solid #eee' }}>
                      <td style={{ padding: 6 }}>{when(e.created_at)}</td>
                      <td style={{ padding: 6 }}>{e.kind}</td>
                      <td style={{ padding: 6 }}>{e.service_id ?? '—'}</td>
                      <td style={{ padding: 6 }}>{e.actor || '—'}</td>
                      <td style={{ padding: 6 }}>{money(e.old_cost_inr)} → {money(e.new_cost_inr)}</td>
                      <td style={{ padding: 6 }}>{money(e.old_sell_inr)} → {money(e.new_sell_inr)}</td>
                      <td style={{ padding: 6 }}>{e.detail || ''}</td>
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
