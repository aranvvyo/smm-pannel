import { useEffect, useMemo, useState } from 'react';
import { get } from '../../api.js';
import { useToast } from '../../ui.jsx';

// Read-only pricing health. Shows every active service that customers cannot
// order right now, and the recent pricing history. Nothing on this page edits a price.
const REASON_LABEL = {
  BELOW_MINIMUM: 'Below minimum markup',
  COST_MISSING: 'Supplier cost unknown',
  COST_STALE: 'Supplier cost not refreshed',
};
const SYMBOL = { INR: '₹', USD: '$', EUR: '€' };
// Amounts are stored in INR; USD and EUR are display conversions only. Tiny values keep
// 4 significant digits so a real price never shows as zero.
function makeMoney(cur, rates) {
  return (v) => {
    if (v === null || v === undefined) return '—';
    const inr = Number(v);
    if (!Number.isFinite(inr)) return '—';
    const rate = cur === 'INR' ? 1 : Number(rates?.[cur]);
    if (!rate) return `₹${inr.toFixed(4).replace(/\.?0+$/, '')}`;
    const x = inr / rate;
    const txt = x >= 0.01 || x === 0
      ? x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
      : x.toLocaleString('en-US', { maximumSignificantDigits: 4, maximumFractionDigits: 8 });
    return `${SYMBOL[cur]}${txt}`;
  };
}
const when = (ms) => (ms ? new Date(Number(ms)).toLocaleString() : '—');

export default function PricingHealth() {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState('health');
  const [cmp, setCmp] = useState(null);
  const [cmpLoading, setCmpLoading] = useState(false);
  const [q, setQ] = useState('');
  const [cur, setCur] = useState(() => { try { return localStorage.getItem('pricing_cur') || 'INR'; } catch { return 'INR'; } });
  const [rates, setRates] = useState(null);
  const money = useMemo(() => makeMoney(cur, rates), [cur, rates]);
  useEffect(() => { get('/api/currency-rates').then((d) => setRates(d.inr_per)).catch(() => {}); }, []);
  const pickCur = (c) => { setCur(c); try { localStorage.setItem('pricing_cur', c); } catch { /* ignore */ } };

  const loadCmp = async () => {
    setCmpLoading(true);
    try { setCmp(await get('/api/admin/pricing/compare')); }
    catch (e) { toast(e.message || 'Could not compare providers.', 'error'); }
    finally { setCmpLoading(false); }
  };
  useEffect(() => { if (tab === 'compare' && !cmp) loadCmp(); }, [tab]);
  const shown = useMemo(() => (cmp?.sectors || []).filter((s) => !q || s.key.toLowerCase().includes(q.toLowerCase())), [cmp, q]);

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
      <div className="flex wrap" style={{ gap: 8 }}>
        <button className={`btn btn-sm ${tab === 'health' ? '' : 'btn-outline'}`} onClick={() => setTab('health')}>Health</button>
        <button className={`btn btn-sm ${tab === 'compare' ? '' : 'btn-outline'}`} onClick={() => setTab('compare')}>Cheapest by sector</button>
        <select className="input" value={cur} onChange={(e) => pickCur(e.target.value)} aria-label="Currency" style={{ width: 'auto', height: 34, padding: '0 10px' }}>
          <option value="INR">₹ INR</option><option value="USD">$ USD</option><option value="EUR">€ EUR</option>
        </select>
        <button className="btn btn-outline btn-sm" disabled={loading || cmpLoading} onClick={() => { load(); if (tab === 'compare') loadCmp(); }}>{loading || cmpLoading ? 'Loading…' : 'Refresh'}</button>
      </div>

      {tab === 'compare' && (
        <div className="mt">
          <p className="muted" style={{ fontSize: '0.88rem' }}>
            Compares supplier cost (INR per 1000) across all your providers for each sector. Read-only: nothing here changes a price or a service.
            Check quality and refill before switching a service to a cheaper supplier.
          </p>
          <input className="input" placeholder="Filter, e.g. Instagram Followers" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 320, marginBottom: 12 }} aria-label="Filter sectors" />
          {cmpLoading && !cmp && <p className="muted">Comparing…</p>}
          {cmp && shown.length === 0 && <p className="muted">No sectors found. Services need a supplier cost and a recognisable name such as "Instagram Followers".</p>}
          {shown.map((s) => (
            <div className="card" key={s.key} style={{ padding: '14px 16px', marginBottom: 12 }}>
              <div className="flex wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
                <b>{s.key}</b>
                <span className="muted" style={{ fontSize: '0.85rem' }}>{s.services} services · {s.providers} providers · up to {s.spread_pct}% cheaper than the dearest</span>
              </div>
              {!s.cheapest ? <div className="muted" style={{ marginTop: 8, fontSize: '0.9rem' }}>No service with a supplier cost found for this sector yet.</div> : <>
              <div style={{ marginTop: 8, fontSize: '0.92rem' }}>
                Cheapest: <b style={{ color: 'var(--success)' }}>{s.cheapest.provider}</b> · {money(s.cheapest.cost_inr)}{s.cheapest.estimated ? ' (est.)' : ''} / 1000 · "{s.cheapest.name}"
                {s.margin_pct !== null && <span className="muted"> · margin at current price {s.margin_pct}%</span>}
                {s.cheapest_refill && <div className="muted">Cheapest with refill: {s.cheapest_refill.provider} · {money(s.cheapest_refill.cost_inr)} / 1000</div>}
              </div>
              <div className="table-wrap" style={{ marginTop: 8 }}>
                <table>
                  <thead><tr><th>Provider</th><th>Best service</th><th>Cost / 1000</th><th>Min–Max</th><th>Refill</th></tr></thead>
                  <tbody>{s.per_provider.map((o) => (
                    <tr key={o.service_id}><td>{o.provider}</td><td>{o.name}</td><td>{money(o.cost_inr)}{o.estimated && <span className="faint" title="Estimated from the supplier rate; the cost has not been refreshed yet"> est.</span>}</td><td>{o.min}–{o.max}</td><td>{o.refill ? 'Yes' : 'No'}</td></tr>
                  ))}</tbody>
                </table>
              </div>
              </>}
            </div>
          ))}
          {cmp && (
            <details className="faint" style={{ fontSize: '0.82rem' }}>
              <summary>Skipped: {cmp.skipped.unclassified} not matched to a sector, {cmp.skipped.no_cost} without any supplier rate</summary>
              {(cmp.skipped.unmatched || []).length > 0 && (
                <div style={{ marginTop: 6, overflowWrap: 'anywhere' }}>
                  Examples of names that did not match a sector:
                  <ul style={{ margin: '4px 0 0 18px' }}>{cmp.skipped.unmatched.map((u) => <li key={u}>{u}</li>)}</ul>
                </div>
              )}
            </details>
          )}
        </div>
      )}

      {tab === 'health' && data && (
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
                    <th>Supplier cost</th>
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

          <h2 className="section-title" style={{ fontSize: '1.15rem', marginTop: 26 }}>Low-price watch (under $0.02 per 1000, or free)</h2>
          {(data.low_price || []).length === 0 ? (
            <p className="muted">No services are priced this low.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>ID</th><th>Service</th><th>Selling rate / 1000</th><th>Supplier cost / 1000</th><th>Note</th></tr></thead>
                <tbody>
                  {data.low_price.map((s) => (
                    <tr key={s.id}>
                      <td className="mono">{s.id}</td><td>{s.name}</td><td>{money(s.admin_rate)}</td><td>{money(s.cost_inr)}</td>
                      <td>{s.free ? 'Free (rate is zero)' : s.cost_inr != null && s.admin_rate < s.cost_inr ? 'Selling below cost' : 'Very low'}</td>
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
