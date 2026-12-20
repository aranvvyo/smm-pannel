import { useEffect, useState } from 'react';
import { get, post } from '../../api.js';
import { useToast, fmtInr, StatusBadge, Empty, Modal } from '../../ui.jsx';
import { rupeesToPaise } from '../../lib/refundCalculator.js';
import { OrderLink } from '../../lib/safeLink.jsx';

const STATUSES = ['ALL', 'AMBIGUOUS', 'SUBMITTING', 'REJECTED', 'PENDING', 'IN_PROGRESS', 'COMPLETED', 'PARTIAL', 'CANCELED', 'CANCELLED', 'FAILED', 'REFUNDED'];
// Orders that must be resolved (reconciled) before any money moves by hand.
const NOT_REFUNDABLE = ['SUBMITTING', 'AMBIGUOUS', 'REJECTED'];
const STILL_RUNNING = ['PENDING', 'IN_PROGRESS'];

const refundableOf = (o) => Math.max(0, Number(o.paid_paise || 0) - Number(o.refunded_paise || 0));
const canRefund = (o) => !NOT_REFUNDABLE.includes(o.status) && refundableOf(o) > 0;

export default function AdminOrders() {
  const toast = useToast();
  const [status, setStatus] = useState('ALL');
  const [q, setQ] = useState('');
  const [orders, setOrders] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [err, setErr] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [refundOrder, setRefundOrder] = useState(null);

  const load = async (st = status, query = q) => {
    try {
      const d = await get(`/api/admin/orders?status=${st}${query ? `&q=${encodeURIComponent(query)}` : ''}`);
      setOrders(d.orders || []); setErr('');
    } catch (x) {
      setErr(x.message || 'Could not load orders.');
    } finally { setLoaded(true); }
  };
  useEffect(() => { load('ALL', ''); }, []);

  const change = (fn) => (v) => { fn(v); load(v, q); };
  const onSearch = (e) => { e.preventDefault(); load(status, q); };

  const act = async (o, kind) => {
    if (busyId) return; // one action at a time: a double click must not send it twice
    if (kind === 'cancel' && !window.confirm(`Cancel #${o.order_ref}? The provider is called; the unused portion may be refunded.`)) return;
    if (kind === 'refill' && !window.confirm(`Request a refill for #${o.order_ref}?`)) return;
    setBusyId(o.id);
    try {
      const d = await post(`/api/admin/orders/${o.id}/${kind}`, {});
      const refundNote = kind === 'cancel' && d.refund_inr > 0
        ? ` — ${fmtInr(d.refund_inr)} refunded.` : '';
      toast(`Order ${d.status}.${refundNote}`, 'success');
      load(status, q);
    } catch (x) { toast(x.message, 'error'); } finally { setBusyId(null); }
  };

  const actions = (o) => (
    <>
      {['PENDING', 'IN_PROGRESS'].includes(o.status) && Number(o.cancel) === 1 && (
        <button className="btn btn-ghost btn-sm" disabled={busyId === o.id} onClick={() => act(o, 'cancel')}>Cancel</button>
      )}
      {['COMPLETED', 'PARTIAL'].includes(o.status) && Number(o.refill) === 1 && (
        <button className="btn btn-ghost btn-sm" disabled={busyId === o.id} onClick={() => act(o, 'refill')}>Refill</button>
      )}
      {canRefund(o) && (
        <button className="btn btn-ghost btn-sm" disabled={busyId === o.id} onClick={() => setRefundOrder(o)}>Refund</button>
      )}
    </>
  );

  const refundedLine = (o) => Number(o.refunded_paise) > 0
    ? <div className="faint" style={{ fontSize: '0.78rem' }}>Refunded {fmtInr(o.refunded_paise)}</div>
    : null;
  // Verified numbers only: unknown shows a dash, never a made-up 0 or full delivery.
  const deliveredOf = (o) => (o.tracking && o.tracking.delivered != null && Number(o.quantity) > 0
    ? `${Number(o.tracking.delivered).toLocaleString()}/${Number(o.quantity).toLocaleString()}`
    : '—');
  return (
    <>
      <h1 className="page-title">Orders</h1>
      <p className="page-sub">Every order across all clients.</p>

      <div className="filter-chips">
        {STATUSES.map((s) => (
          <button key={s} className={`chip ${status === s ? 'active' : ''}`} onClick={() => change(setStatus)(s)}>{s}</button>
        ))}
      </div>

      <form onSubmit={onSearch} className="flex mb" style={{ marginBottom: 18 }}>
        <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search email or order ref…" style={{ maxWidth: 340 }} />
        <button className="btn btn-outline">Search</button>
      </form>

      {err && <div className="field-error" style={{ margin: '12px 0' }}>{err}</div>}
      {loaded && orders.length === 0 ? (
        <div className="card"><Empty icon="package" text="No orders match." /></div>
      ) : (
        <>
          {/* Wide screens: table. Narrow screens: one card per order (see .orders-cards). */}
          <div className="card orders-table" style={{ padding: 0, overflow: 'hidden' }}>
            <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
              <table>
                <thead>
                  <tr><th>Order</th><th>Client</th><th>Service</th><th>Qty</th><th>Amount</th><th>Status</th><th>Delivered</th><th>Created (IST)</th><th></th></tr>
                </thead>
                <tbody>
                  {orders.map((o) => (
                    <tr key={o.id}>
                      <td>
                        <div className="mono" style={{ color: 'var(--info)', whiteSpace: 'nowrap' }}>{o.order_ref}</div>
                        <SupplierIds o={o} />
                      </td>
                      <td>{o.email}</td>
                      <td>
                        <div>{o.service_name}</div>
                        <CustomerLink o={o} />
                      </td>
                      <td>{Number(o.quantity || 0).toLocaleString()}</td>
                      <td>
                        {fmtInr(o.price_inr)}
                        <div className="faint" style={{ fontSize: '0.78rem' }}>base {fmtInr(o.base_cost_inr)}</div>
                        {refundedLine(o)}
                      </td>
                      <td><StatusBadge status={o.status} /></td>
                      <td className="faint">{deliveredOf(o)}</td>
                      <td className="faint">{o.created_at_ist}</td>
                      <td><div className="flex">{actions(o)}</div></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <ul className="orders-cards" aria-label="Orders">
            {orders.map((o) => (
              <li key={o.id} className="order-card">
                <div className="order-card-head">
                  <div style={{ minWidth: 0 }}>
                    <div className="mono" style={{ color: 'var(--info)', wordBreak: 'break-all' }}>{o.order_ref}</div>
                    <div className="faint" style={{ fontSize: '0.82rem', wordBreak: 'break-all' }}>{o.email}</div>
                    <SupplierIds o={o} />
                  </div>
                  <StatusBadge status={o.status} />
                </div>
                <div style={{ marginTop: 10, fontWeight: 600 }}>{o.service_name}</div>
                <CustomerLink o={o} />
                <div className="faint" style={{ fontSize: '0.85rem', marginTop: 4 }}>
                  Qty {Number(o.quantity || 0).toLocaleString()} · Delivered {deliveredOf(o)} · {o.created_at_ist}
                </div>
                <div style={{ marginTop: 6 }}>
                  <span>{fmtInr(o.price_inr)}</span>
                  <span className="faint" style={{ marginLeft: 8, fontSize: '0.85rem' }}>base {fmtInr(o.base_cost_inr)}</span>
                  {refundedLine(o)}
                </div>
                {(['PENDING', 'IN_PROGRESS', 'COMPLETED', 'PARTIAL'].includes(o.status) || canRefund(o)) && (
                  <div className="order-card-actions">{actions(o)}</div>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

      {refundOrder && (
        <RefundModal
          order={refundOrder}
          onClose={() => setRefundOrder(null)}
          onDone={() => { setRefundOrder(null); load(status, q); }}
        />
      )}
    </>
  );
}

// Admin only: the supplier's own order and service IDs. Never shown on the customer side.
function SupplierIds({ o }) {
  if (!o.provider_order_id && !o.supplier_service_id) return null;
  return (
    <div className="faint" style={{ fontSize: '0.78rem', marginTop: 2, maxWidth: 240, overflowWrap: 'anywhere' }}>
      Supplier order: <span className="mono">{o.provider_order_id || '—'}</span>
      {' · '}Supplier service: <span className="mono">{o.supplier_service_id || '—'}</span>
    </div>
  );
}

// The link the customer put in the order, exactly as entered. Clickable when it is a web address.
function CustomerLink({ o }) {
  if (!o.link) return null;
  return (
    <div style={{ fontSize: '0.8rem', marginTop: 3, maxWidth: 210 }}>
      <span className="faint">Link: </span>
      <OrderLink value={o.link} />
    </div>
  );
}

// Full refund = everything still paid for this order. Partial = an amount typed, up to that.
function RefundModal({ order, onClose, onDone }) {
  const toast = useToast();
  const paid = Number(order.paid_paise || 0);
  const refunded = Number(order.refunded_paise || 0);
  const refundable = refundableOf(order);
  const [mode, setMode] = useState('full');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const typedPaise = rupeesToPaise(amount);
  const partialError = mode === 'partial' && amount.trim() !== ''
    ? (typedPaise === null
      ? 'Enter an amount in rupees, for example 120.'
      : typedPaise > refundable
        ? `At most ${fmtInr(refundable)} can be refunded for this order.`
        : '')
    : '';
  const amountPaise = mode === 'full' ? refundable : typedPaise;
  const amountOk = mode === 'full' || (typedPaise !== null && typedPaise > 0 && typedPaise <= refundable);
  const reasonLen = reason.trim().length;
  const reasonOk = reasonLen >= 3 && reasonLen <= 200;
  const canSubmit = !busy && amountOk && reasonOk && !partialError;

  const submit = async (e) => {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true); setErr('');
    try {
      const body = { mode, reason: reason.trim() };
      if (mode === 'partial') body.amount_paise = amountPaise;
      const d = await post(`/api/admin/orders/${order.id}/refund`, body);
      toast(`Refunded ${fmtInr(d.refunded_paise)} to the customer's wallet.${d.status === 'REFUNDED' ? ' Order marked REFUNDED.' : ''}`, 'success');
      onDone();
    } catch (x) {
      setErr(x.message || 'Refund failed. Nothing was changed.');
      setBusy(false);
    }
  };

  return (
    <Modal onClose={busy ? () => {} : onClose} title={`Refund #${order.order_ref}`}>
      <form onSubmit={submit} noValidate>
        <dl className="refund-summary">
          <div><dt>Paid for this order</dt><dd>{fmtInr(paid)}</dd></div>
          <div><dt>Already refunded</dt><dd>{fmtInr(refunded)}</dd></div>
          <div><dt>Can still be refunded</dt><dd><b>{fmtInr(refundable)}</b></dd></div>
        </dl>

        <div className="refund-choice" role="group" aria-label="Refund type">
          <button type="button" aria-pressed={mode === 'full'} className={`btn ${mode === 'full' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setMode('full')} disabled={busy}>
            Full refund
          </button>
          <button type="button" aria-pressed={mode === 'partial'} className={`btn ${mode === 'partial' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setMode('partial')} disabled={busy}>
            Partial refund
          </button>
        </div>

        {mode === 'full' ? (
          <p className="page-sub" style={{ marginTop: 12 }}>
            {fmtInr(refundable)} goes back to the customer's wallet. Their total spent on this order is reduced by the same amount.
          </p>
        ) : (
          <div className="field" style={{ marginTop: 12 }}>
            <label className="label" htmlFor="refund-amount">Amount to refund (₹)</label>
            <input
              id="refund-amount" className="input" inputMode="decimal" autoComplete="off"
              value={amount} onChange={(e) => setAmount(e.target.value)} disabled={busy}
              placeholder={`Up to ${(refundable / 100).toFixed(2)}`}
            />
            {partialError
              ? <div className="field-error">{partialError}</div>
              : <div className="faint" style={{ fontSize: '0.8rem', marginTop: 4 }}>
                  {typedPaise && amountOk ? `The customer's wallet gets ${fmtInr(typedPaise)}.` : `Up to ${fmtInr(refundable)}.`}
                </div>}
          </div>
        )}

        <div className="field" style={{ marginTop: 12 }}>
          <label className="label" htmlFor="refund-reason">Reason (kept in the admin log)</label>
          <textarea
            id="refund-reason" className="input" rows={3} value={reason}
            onChange={(e) => setReason(e.target.value)} disabled={busy} maxLength={200}
            placeholder="For example: order never started at the supplier"
          />
          <div className="faint" style={{ fontSize: '0.8rem', marginTop: 4 }}>{reasonLen}/200 · at least 3 characters</div>
        </div>

        {STILL_RUNNING.includes(order.status) && (
          <div className="vc-status pending" style={{ marginTop: 12 }}>
            <span>This order is still running at the supplier. A refund does not cancel it. Cancel it first if you do not want it delivered.</span>
          </div>
        )}

        {err && <div className="field-error" style={{ marginTop: 12 }} role="alert">{err}</div>}

        <div className="refund-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>Close</button>
          <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
            {busy ? 'Refunding…' : `Refund ${fmtInr(amountPaise || 0)}`}
          </button>
        </div>
      </form>
    </Modal>
  );
}
