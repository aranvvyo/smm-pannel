import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { get, post } from '../../api.js';
import { usePoll, useToast, fmtInrAbs, timeAgo, StatusBadge, Empty } from '../../ui.jsx';
import { OrderLink } from '../../lib/safeLink.jsx';

const FILTERS = ['ALL', 'UNKNOWN', 'CANCELLED', 'PENDING', 'IN_PROGRESS', 'PARTIAL', 'COMPLETED', 'CANCELED', 'FAILED', 'REFUNDED'];

// Progress comes from the server's verified tracking data (never computed from
// defaults). Unknown values show "Awaiting supplier data", not 0% or 100%.
const STATE_LABEL = { live: 'Live', delayed: 'Delayed', unavailable: 'Unavailable' };
const STATE_CLASS = { live: 'badge-success', delayed: 'badge-warn', unavailable: 'badge-danger' };

function fmtEta(ms) {
  const m = Math.round((ms - Date.now()) / 60000);
  if (m < 1) return '<1 min';
  if (m < 90) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

function ProgressCell({ o }) {
  const t = o.tracking;
  const qty = Number(o.quantity) || 0;
  const known = t && t.percent != null && t.delivered != null;
  const pct = known ? t.percent : 0;
  const color = o.status === 'COMPLETED'
    ? 'var(--success)'
    : o.status === 'PARTIAL' ? 'var(--info)' : 'var(--accent-2)';
  const showState = t && STATE_LABEL[t.state];
  return (
    <div style={{ minWidth: 150 }}>
      <div className="flex between" style={{ fontSize: '0.78rem', marginBottom: 4 }}>
        <span className="faint">{known ? `${t.delivered.toLocaleString()} / ${qty.toLocaleString()}` : 'Awaiting first update'}</span>
        <span className="faint">{known ? `${pct}%` : '—'}</span>
      </div>
      <div style={{ height: 5, borderRadius: 99, background: 'rgba(148,163,184,0.15)', overflow: 'hidden' }}
        role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={known ? pct : undefined}>
        <div style={{ width: `${pct}%`, height: '100%', borderRadius: 99, background: color, transition: 'width 0.4s ease' }} />
      </div>
      {t && (
        <div className="faint" style={{ fontSize: '0.72rem', marginTop: 5, display: 'flex', flexWrap: 'wrap', gap: '2px 8px', alignItems: 'center' }}>
          {showState && <span className={`badge ${STATE_CLASS[t.state]}`} title="How recent the verified delivery data is">{STATE_LABEL[t.state]}</span>}
          {t.last_verified_at && t.state !== 'final' && <span>updated {timeAgo(t.last_verified_at)}</span>}
          {t.start_count != null && <span>start {Number(t.start_count).toLocaleString()}</span>}
          {t.current_count != null && <span>now {Number(t.current_count).toLocaleString()}</span>}
          {known && t.remaining > 0 && <span>{t.remaining.toLocaleString()} left</span>}
          {t.rate_per_hour != null && <span>~{Math.round(t.rate_per_hour).toLocaleString()}/h</span>}
          {t.eta_at != null && <span title="Approximate, based on recent verified delivery">ETA ≈ {fmtEta(t.eta_at)}</span>}
        </div>
      )}
    </div>
  );
}

export default function Orders() {
  const [orders, setOrders] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [filter, setFilter] = useState('ALL');
  const [q, setQ] = useState('');
  const [refillBusy,setRefillBusy]=useState(null);
  const [refillError,setRefillError]=useState('');
  const toast=useToast();
  async function refill(order){
    if(refillBusy!==null)return;
    setRefillBusy(order.id);setRefillError('');
    try{
      const result=await post(`/api/orders/${order.id}/refill`,{});
      toast(result.message,'success');
    }catch(e){setRefillError(e.message);}
    finally{
      try{setOrders((await get('/api/orders')).orders);}catch{setRefillError('Could not refresh refill status. Check again before retrying.');}
      setRefillBusy(null);
    }
  }

  usePoll(async () => {
    const d = await get('/api/orders');
    setOrders(d.orders);
    setLoaded(true);
  }, 10000);

  const counts = useMemo(() => {
    const c = { ALL: orders.length };
    for (const o of orders) c[o.status] = (c[o.status] || 0) + 1;
    return c;
  }, [orders]);

  // Search matches order ID, service name and the link/username; status chips narrow further.
  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return orders.filter((o) => (filter === 'ALL' || o.status === filter)
      && (!needle || [o.order_ref, o.service_name, o.link].some((v) => String(v || '').toLowerCase().includes(needle))));
  }, [orders, filter, q]);

  return (
    <>
      <header className="cx-page-head">
        <span className="cx-kicker">Order history</span>
        <h1 className="page-title">My Orders</h1>
        <p className="page-sub">Live status of every order — updates automatically.</p>
      </header>
      {refillError&&<div className="field-error" role="alert">{refillError}</div>}

      <div className="filter-bar">
        <div className="input-shell filter-search">
          <input className="input-inner" type="search" value={q} onChange={(e) => setQ(e.target.value)}
            placeholder="Search order ID, service or link" aria-label="Search orders" />
        </div>
        <div className="filter-bar" style={{ margin: 0 }} role="group" aria-label="Filter by status">
          {FILTERS.filter((f) => f === 'ALL' || counts[f]).map((s) => (
            <button key={s} type="button" className="chip" aria-pressed={filter === s} onClick={() => setFilter(s)}>
              {s.replace('_', ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase())}
              <span className="chip-count">{counts[s] ?? 0}</span>
            </button>
          ))}
        </div>
      </div>

      {loaded && visible.length === 0 ? (
        <div className="card"><Empty icon="package" text={orders.length === 0 ? 'You haven\'t placed any orders yet.' : q.trim() ? 'No orders match your search.' : 'No orders with this status.'} /></div>
      ) : (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table className="resp-table">
              <thead>
                <tr><th>Order</th><th>Service</th><th>Qty</th><th>Progress</th><th>Status</th><th>Price</th><th>When</th><th><span className="sr-only">Actions</span></th></tr>
              </thead>
              <tbody>
                {visible.map((o) => (
                  <tr key={o.id} id={`o${o.id}`}>
                    <td className="mono" style={{ color: 'var(--info)' }} data-label="Order">{o.order_ref}</td>
                    <td data-label="Service">{o.service_name}{o.manually_imported && <span className="badge badge-info" style={{ marginLeft: 6 }} title="Recovered by InstaSMM support from your records">Imported (manual)</span>}<div className="faint" style={{ fontSize: '0.8rem' }}>{o.category_name}</div>{o.link && <div style={{ fontSize: '0.8rem', marginTop: 4, maxWidth: 280 }}><span className="faint">Link: </span><OrderLink value={o.link} /></div>}</td>
                    <td data-label="Qty">{o.quantity == null ? 'Unknown' : Number(o.quantity).toLocaleString()}</td>
                    <td data-label="Progress">
                      {!o.manually_imported && ['PENDING', 'IN_PROGRESS', 'PARTIAL', 'COMPLETED'].includes(o.status) && o.tracking
                        ? <ProgressCell o={o} />
                        : <span className="faint">—</span>}
                    </td>
                    <td data-label="Status"><StatusBadge status={o.status} /></td>
                    <td data-label="Price">
                      {o.price_inr == null ? 'Not recorded' : fmtInrAbs(o.price_inr)}
                      {o.discount_inr > 0 && <div className="faint" style={{ fontSize: '0.78rem' }}>−{fmtInrAbs(o.discount_inr)} coupon</div>}
                    </td>
                    <td className="faint" data-label="When">{o.created_at ? timeAgo(o.created_at) : 'Date unknown'}</td>
                    <td>
                      {o.refill&&!o.refill.supported&&<p className="faint" style={{fontSize:'0.78rem',maxWidth:220,whiteSpace:'normal'}}>Refill is not offered for this service.</p>}
                      {o.refill?.supported&&<div style={{minWidth:180,maxWidth:260}}>
                        <button type="button" className="btn btn-outline btn-sm" disabled={refillBusy!==null||!o.refill.eligible} onClick={()=>refill(o)}>{refillBusy===o.id?'Requesting…':'Request refill'}</button>
                        {o.refill.reason&&<p className="faint" style={{fontSize:'0.78rem',whiteSpace:'normal'}}>{o.refill.reason}</p>}
                        {o.refill.next_eligible_at&&<p className="faint">Retry after {new Date(o.refill.next_eligible_at).toLocaleString()}</p>}
                        {!!o.refill.history.length&&<details><summary>Refill history ({o.refill.history.length})</summary>{o.refill.history.map(r=><p key={r.id} className="faint" style={{fontSize:'0.78rem',whiteSpace:'normal'}}>{r.status} · {new Date(r.requested_at).toLocaleString()}{r.reason&&` · ${r.reason.replaceAll('_',' ').toLowerCase()}`}</p>)}</details>}
                      </div>}
                      {o.service_id && !o.manually_imported && (
                        <Link className="btn btn-ghost btn-sm" to={`/order?service=${encodeURIComponent(o.service_id)}&qty=${encodeURIComponent(o.quantity)}`}>
                          Reorder
                        </Link>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}
