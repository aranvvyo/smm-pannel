import { useEffect, useState } from 'react';
import { calculateMargin, CALC_DEFAULTS, MIN_MARKUP_PERCENT } from '../../lib/marginCalc.js';
import { get, post } from '../../api.js';
import { usePoll, fmtInr, fmtUsd, timeAgo, StatusBadge, LineChart, BarChart } from '../../ui.jsx';

export default function AdminDashboard() {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const [period, setPeriod] = useState('daily');
  const [tick, setTick] = useState(0);

  usePoll(async () => {
    try { setD(await get(`/api/admin/dashboard?period=${period}`)); setErr(''); }
    catch (x) { setErr(x.message || 'Could not load the dashboard.'); }
  }, 20000, [period, tick]);

  if (!d) return err
    ? <div className="field-error">{err} <span className="faint">It retries automatically every 20 seconds.</span></div>
    : <div className="faint">Loading dashboard…</div>;

  const m = d.metrics;
  const series = d.series || [];

  return (
    <>
      <h1 className="page-title">Dashboard</h1>
      <p className="page-sub">Sales, profit and deposits — IST buckets, live numbers. Profit is after refunds and supplier cost.</p>

      <ClearStats resetAt={d.statsResetAt} onDone={() => setTick((n) => n + 1)} />

      <div className="grid grid-4">
        <ProfitTile label="Profit today" p={m.daily} />
        <ProfitTile label="Profit this month" p={m.monthly} />
        <ProfitTile label="Overall profit" p={m.overall} highlight />
        <div className="card stat-tile">
          <div className="card-label">Crypto deposits</div>
          <div className="stat-n">{fmtInr(m.total)}</div>
          <div className="stat-d">{m.count} confirmed · {m.today_count} today · {fmtInr(m.today)} today</div>
        </div>
      </div>
      {m.overall.missingCostOrders > 0 && (
        <div className="faint" style={{ marginTop: 8, fontSize: '0.85rem' }}>
          {m.overall.missingCostOrders} order(s) have no recorded supplier cost, so they are not in the profit figures.
        </div>
      )}

      <PeriodPanel period={period} setPeriod={setPeriod} summary={d.summary} urgent={d.urgent} />

      <LiveBalances />

      <SupplierQueue />

      <MarginCalculator />

      <div className="grid grid-2" style={{ marginTop: 20 }}>
        <div className="card chart-card">
          <div className="chart-head">
            <span className="chart-title">Daily profit</span>
            <span className="chart-legend">Last 14 days</span>
          </div>
          <LineChart data={series} valueKey="profitInr" height={200} formatValue={fmtInr} ariaLabel="Daily profit for the last 14 days" />
        </div>
        <div className="card chart-card">
          <div className="chart-head">
            <span className="chart-title">Daily deposits</span>
            <span className="chart-legend">Last 14 days</span>
          </div>
          <BarChart data={series} valueKey="depositsInr" height={200} formatValue={fmtInr} ariaLabel="Daily deposits for the last 14 days" />
        </div>
      </div>

      <div className="grid grid-2" style={{ marginTop: 20 }}>
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <div className="flex between" style={{ padding: '14px 18px', borderBottom: '1px solid var(--border-soft)' }}>
            <b>Recent orders</b>
          </div>
          <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table>
              <thead><tr><th>Order</th><th>Service</th><th>Status</th><th>Total</th><th>When</th></tr></thead>
              <tbody>
                {d.recentOrders.map((o) => (
                  <tr key={o.id}>
                    <td className="mono" style={{ color: 'var(--info)' }}>{o.order_ref}</td>
                    <td>{o.service_name}<div className="faint" style={{ fontSize: '0.78rem' }}>{o.email}</div></td>
                    <td><StatusBadge status={o.status} /></td>
                    <td>{fmtInr(o.price_inr)}</td>
                    <td className="faint">{timeAgo(o.created_at)}</td>
                  </tr>
                ))}
                {d.recentOrders.length === 0 && <tr><td colSpan={5} className="faint">No orders yet.</td></tr>}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <div className="flex between" style={{ padding: '14px 18px', borderBottom: '1px solid var(--border-soft)' }}>
            <b>Recent deposits</b>
          </div>
          <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table>
              <thead><tr><th>User</th><th>Amount</th><th>Coin</th><th>Status</th></tr></thead>
              <tbody>
                {d.recentDeposits.map((dp) => (
                  <tr key={dp.id}>
                    <td>{dp.email}</td>
                    <td>{fmtUsd((dp.amount_usd || 0) / 100)} <span className="faint">≈ {fmtInr(dp.amount_inr)}</span></td>
                    <td>{dp.currency}</td>
                    <td>
                      <span className={`badge ${dp.status === 'confirmed' ? 'badge-success' : dp.status === 'pending' ? 'badge-warn' : 'badge-muted'}`}>
                        <span className="dot" style={{ background: dp.status === 'confirmed' ? 'var(--success)' : 'var(--warn)' }} />
                        {dp.status}
                      </span>
                    </td>
                  </tr>
                ))}
                {d.recentDeposits.length === 0 && <tr><td colSpan={4} className="faint">No deposits yet.</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </>
  );
}

// Live balances, refreshed every 60 seconds: the supplier accounts (read-only
// balance calls) and the crypto wallets (Apirone). A failed read shows its
// error or "unavailable" — never a fabricated number.
// Top four coins only (matches config.topCryptos on the server).
const WALLETS = [
  { id: 'LTC', label: 'Litecoin (LTC)', decimals: 8 },
  { id: 'BTC', label: 'Bitcoin (BTC)', decimals: 8 },
  { id: 'TRC20_USDT', label: 'USDT (TRC20)', decimals: 6 },
  { id: 'BEP20_USDT', label: 'USDT (BEP20)', decimals: 18 },
];

// "Clear Dashboard Data": restarts the statistics only (profit, spending, deposits and
// order counts). It never deletes or changes orders, users, wallets or deposits, and
// "Show full history" brings the old numbers back.
function ClearStats({ resetAt, onDone }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const run = async (path, body, okMsg) => {
    setBusy(true); setMsg('');
    try { await post(path, body); setConfirming(false); setMsg(okMsg); onDone(); }
    catch (x) { setMsg(x.message || 'Could not update the dashboard.'); }
    finally { setBusy(false); }
  };

  return (
    <div className="card" style={{ marginBottom: 16 }}>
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

function LiveBalances() {
  const [supplier, setSupplier] = useState(null);
  const [wallet, setWallet] = useState(null);
  const [walletOff, setWalletOff] = useState(false);
  const [at, setAt] = useState(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const s = await get('/api/admin/dashboard/supplier-balances');
        if (alive) setSupplier(s.providers || []);
      } catch { if (alive) setSupplier([]); }
      try {
        const w = await get('/api/admin/withdrawals/balances');
        if (alive) { setWallet(w.balances || {}); setWalletOff(false); }
      } catch { if (alive) setWalletOff(true); }
      if (alive) setAt(new Date());
    };
    load();
    const t = setInterval(load, 60000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const coin = (minor, dec) => (Number(minor || 0) / Math.pow(10, dec)).toLocaleString('en-US', { maximumFractionDigits: dec });

  return (
    <div className="card" style={{ marginTop: 20 }}>
      <div className="flex between" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
        <b>Live balances</b>
        <span className="faint" style={{ fontSize: '0.8rem' }}>
          Refreshes every 60s{at ? ` · updated ${at.toLocaleTimeString('en-IN')}` : ''}
        </span>
      </div>
      <div className="grid grid-2">
        <div>
          <div className="card-label" style={{ marginBottom: 8 }}>Supplier accounts</div>
          {supplier === null && <div className="faint">Loading…</div>}
          {supplier && supplier.length === 0 && <div className="faint">No active suppliers.</div>}
          {supplier && supplier.map((p) => (
            <div key={p.id} className="flex between" style={{ padding: '6px 0', borderBottom: '1px solid var(--border-soft)' }}>
              <span>{p.name}</span>
              {p.error
                ? <span className="faint" style={{ fontSize: '0.8rem' }} title={p.error}>Unavailable</span>
                : <b className="mono">{Number(p.balance).toLocaleString('en-IN', { maximumFractionDigits: 2 })} {p.currency}</b>}
            </div>
          ))}
        </div>
        <div>
          <div className="card-label" style={{ marginBottom: 8 }}>Crypto wallets</div>
          {walletOff && <div className="faint">Apirone is not configured or unreachable.</div>}
          {!walletOff && wallet === null && <div className="faint">Loading…</div>}
          {!walletOff && wallet && WALLETS.map((w) => (
            <div key={w.id} className="flex between" style={{ padding: '6px 0', borderBottom: '1px solid var(--border-soft)' }}>
              <span>{w.label}</span>
              {wallet[w.id] == null
                ? <span className="faint" style={{ fontSize: '0.8rem' }}>Unavailable</span>
                : <b className="mono">{coin(wallet[w.id], w.decimals)}</b>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// Orders the supplier could not fund yet. They are waiting for a top-up and the
// customer sees them as Pending. Admin only. Shows fixed categories, never supplier text.
function SupplierQueue() {
  const [rows, setRows] = useState(null);
  const [msg, setMsg] = useState('');
  const load = async () => {
    try { const d = await get('/api/admin/supplier-queue'); setRows(d.queue || []); }
    catch (x) { setMsg(x.message || 'Could not load the supplier queue.'); }
  };
  useEffect(() => {
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (fn) => {
    setMsg('');
    try { await fn(); await load(); }
    catch (x) { setMsg(x.message || 'That did not go through.'); }
  };
  const ago = (ms) => {
    const m = Math.round((Date.now() - Number(ms)) / 60000);
    return m < 60 ? `${m} min` : `${Math.round(m / 60)} h`;
  };

  if (rows === null) return null;
  return (
    <div className="card" style={{ marginTop: 20 }}>
      <div className="flex between" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
        <b>Waiting for supplier top-up</b>
        <span className="faint" style={{ fontSize: '0.8rem' }}>{rows.length} order{rows.length === 1 ? '' : 's'} · the customer sees these as Pending</span>
      </div>
      {msg && <div className="field-error" style={{ marginBottom: 10 }}>{msg}</div>}
      {rows.length === 0 && <div className="faint">Nothing is waiting.</div>}
      {rows.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Order</th><th>Service</th><th>Supplier</th><th>Qty</th><th>Waiting</th><th>Tries</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.order_id}>
                  <td className="mono">{r.order_ref}</td>
                  <td>{r.service_name || '—'}</td>
                  <td>{r.provider_name || '—'}</td>
                  <td>{Number(r.quantity).toLocaleString('en-IN')}</td>
                  <td className="faint">{ago(r.created_at)}</td>
                  <td>{r.attempts}</td>
                  <td>{r.status === 'held' ? 'Needs review' : r.status === 'submitting' ? 'Sending' : 'Waiting'}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {r.status === 'waiting' && (
                      <button className="btn btn-outline btn-sm" onClick={() => act(() => post(`/api/admin/supplier-queue/${r.order_id}/retry`, {}))}>Retry now</button>
                    )}
                    {r.status === 'waiting' && (
                      <button className="btn btn-ghost btn-sm" style={{ marginLeft: 6 }}
                        onClick={() => window.confirm(`Cancel ${r.order_ref} and refund the customer?`) && act(() => post(`/api/admin/supplier-queue/${r.order_id}/cancel-refund`, {}))}>
                        Cancel &amp; refund
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const PERIODS = [['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly'], ['lifetime', 'Lifetime']];

// Period switcher, period summary, and the urgent panel (order counts and the top client).
function PeriodPanel({ period, setPeriod, summary, urgent }) {
  const p = summary?.profit;
  return (
    <>
      <div className="flex wrap" role="group" aria-label="Summary period" style={{ marginTop: 20, gap: 8, alignItems: 'center' }}>
        {PERIODS.map(([id, label]) => (
          <button key={id} type="button" aria-pressed={period === id}
            className={`btn ${period === id ? 'btn-primary' : 'btn-outline'}`}
            onClick={() => setPeriod(id)}>{label}</button>
        ))}
        {summary && <span className="faint" style={{ fontSize: '0.85rem' }}>{summary.label}</span>}
      </div>
      <div className="grid grid-4" style={{ marginTop: 12 }}>
        <div className="card stat-tile">
          <div className="card-label">Profit</div>
          <div className="stat-n">{fmtInr(p?.profitInr || 0)}</div>
          <div className="stat-d">{p?.orders || 0} orders counted</div>
        </div>
        <div className="card stat-tile">
          <div className="card-label">Revenue</div>
          <div className="stat-n">{fmtInr(p?.revenueInr || 0)}</div>
          <div className="stat-d">after refunds</div>
        </div>
        <div className="card stat-tile">
          <div className="card-label">Deposits</div>
          <div className="stat-n">{fmtInr(summary?.depositsInr || 0)}</div>
          <div className="stat-d">{summary?.depositCount || 0} confirmed</div>
        </div>
        <div className="card stat-tile">
          <div className="card-label">Orders</div>
          <div className="stat-n">{urgent?.orders?.total ?? 0}</div>
          <div className="stat-d">{urgent?.orders?.open ?? 0} open now</div>
        </div>
      </div>
      <div className="card" style={{ marginTop: 12 }}>
        <div className="card-label">Urgent</div>
        <div className="grid grid-3" style={{ marginTop: 10, gap: 12 }}>
          <div><div className="faint" style={{ fontSize: '0.8rem' }}>Open orders (need action)</div><b className="mono">{urgent?.orders?.open ?? 0}</b></div>
          <div><div className="faint" style={{ fontSize: '0.8rem' }}>Partial</div><b className="mono">{urgent?.orders?.partial ?? 0}</b></div>
          <div><div className="faint" style={{ fontSize: '0.8rem' }}>Failed</div><b className="mono">{urgent?.orders?.failed ?? 0}</b></div>
        </div>
        <div style={{ marginTop: 14 }}>
          <div className="faint" style={{ fontSize: '0.8rem' }}>MVP client ({summary?.label || '—'})</div>
          {urgent?.mvp ? (
            <div style={{ marginTop: 4, wordBreak: 'break-all' }}>
              <b>{urgent.mvp.email}</b>
              <span className="faint"> · {urgent.mvp.orders} orders · {fmtInr(urgent.mvp.spentInr)} spent</span>
            </div>
          ) : (
            <div className="faint" style={{ marginTop: 4 }}>No orders in this period yet.</div>
          )}
        </div>
      </div>
    </>
  );
}

// One profit period. Margin is profit ÷ revenue; markup is profit ÷ supplier cost.
function ProfitTile({ label, p, highlight = false }) {
  return (
    <div className={`card stat-tile${highlight ? ' card-gradient' : ''}`}>
      <div className="card-label">{label}</div>
      <div className="stat-n">{fmtInr(p.profitInr)}</div>
      <div className="stat-d">{p.orders} orders · revenue {fmtInr(p.revenueInr)} · cost {fmtInr(p.costInr)}</div>
      <div className="stat-d">margin {p.marginPct}% · markup {p.markupPct}%</div>
    </div>
  );
}

// Type a supplier cost and a selling price (or a markup) to see profit and margin
// before setting a price. Nothing here changes any price.
function MarginCalculator() {
  const [v, setV] = useState({ ...CALC_DEFAULTS });
  const set = (key) => (e) => setV((x) => ({ ...x, [key]: e.target.value }));
  const reset = () => setV({ ...CALC_DEFAULTS });
  const r = calculateMargin(v);
  const money = (n) => '₹' + Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const field = { display: 'grid', gap: 4, fontSize: 14 };

  return (
    <div className="card" style={{ marginTop: 20 }}>
      <div className="flex between" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
        <b>Profit & margin calculator</b>
        <button className="btn btn-ghost btn-sm" type="button" onClick={reset}>Reset</button>
      </div>
      <div className="grid grid-4" style={{ alignItems: 'end' }}>
        <label style={field}>
          <span className="faint">Quantity</span>
          <input className="input" inputMode="numeric" value={v.quantity} onChange={set('quantity')} />
        </label>
        <label style={field}>
          <span className="faint">Supplier cost per 1000 (₹)</span>
          <input className="input" inputMode="decimal" value={v.costPer1k} onChange={set('costPer1k')} />
        </label>
        <label style={field}>
          <span className="faint">Selling price per 1000 (₹, optional)</span>
          <input className="input" inputMode="decimal" value={v.sellPer1k} onChange={set('sellPer1k')} />
        </label>
        <label style={field}>
          <span className="faint">Markup % (if no selling price)</span>
          <input className="input" inputMode="decimal" value={v.markupPct} onChange={set('markupPct')} />
        </label>
      </div>

      {!r.ok ? (
        <div className="faint" style={{ marginTop: 14 }}>{r.message}</div>
      ) : (
        <div style={{ marginTop: 14, display: 'grid', gap: 6, fontSize: 15 }}>
          <div>Cost for {Number(v.quantity).toLocaleString('en-IN')}: <b>{money(r.costTotal)}</b></div>
          <div>Customer pays for this quantity: <b>{money(r.sellTotal)}</b> <span className="faint">({r.source})</span></div>
          <div>Profit: <b style={{ color: r.loss ? 'var(--danger)' : 'var(--success)' }}>{money(r.profit)}</b></div>
          <div>Margin: <b>{r.marginPct.toFixed(2)}%</b> · Markup on cost: <b>{r.markupPct.toFixed(2)}%</b></div>
          <div className="faint">Minimum selling price: {money(r.minSellPer1k)} per 1000 ({MIN_MARKUP_PERCENT}% markup)</div>
          {r.message && (
            <div style={{ color: r.loss ? 'var(--danger)' : 'var(--warn)' }}>{r.message}</div>
          )}
        </div>
      )}
    </div>
  );
}
