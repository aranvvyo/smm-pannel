import { useEffect, useState } from 'react';
import { get, post } from '../../api.js';
import { useToast } from '../../ui.jsx';

const TABS = [['pending', 'Pending'], ['approved', 'Approved'], ['rejected', 'Rejected']];
const rupees = (paise) => `₹${(Number(paise || 0) / 100).toFixed(2)}`;
const supplierAmount = (value, currency) => {
  if (value == null) return '—';
  const text = Number(value).toFixed(4).replace(/\.?0+$/, '');
  return `${currency && currency !== 'INR' ? `${currency} ` : '₹'}${text}`;
};

function Candidate({ c, onDecided }) {
  const toast = useToast();
  const [amount, setAmount] = useState((Number(c.suggested_paise) / 100).toFixed(2));
  const [busy, setBusy] = useState(false);
  const pending = c.status === 'pending';
  const confirmedByTransaction = c.supplier_refund_source === 'transaction';

  const approve = async () => {
    const paise = Math.round(Number(amount) * 100);
    if (!Number.isFinite(paise) || paise <= 0) { toast('Enter an amount greater than zero.', 'error'); return; }
    setBusy(true);
    try {
      const out = await post(`/api/admin/refund-candidates/${c.id}/approve`, { amount_paise: paise });
      toast(`Credited ${rupees(out.credited_paise)} to ${c.user_email}.`, 'success');
      onDecided();
    } catch (e) { toast(e.message || 'Could not approve.', 'error'); }
    finally { setBusy(false); }
  };

  const reject = async () => {
    if (!window.confirm(`Reject the refund for order ${c.order_ref}? No money will move.`)) return;
    setBusy(true);
    try {
      await post(`/api/admin/refund-candidates/${c.id}/reject`, {});
      toast('Rejected. No money moved.', 'success');
      onDecided();
    } catch (e) { toast(e.message || 'Could not reject.', 'error'); }
    finally { setBusy(false); }
  };

  return (
    <div style={{ border: '1px solid #d9d9d9', borderRadius: 12, padding: 14, marginBottom: 12, background: '#fff', maxWidth: '100%', overflowWrap: 'anywhere' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
        <strong>Order {c.order_ref}</strong>
        <span style={{ fontSize: 13, color: '#555' }}>{c.status === 'pending' ? 'Partial / refund' : c.status}</span>
      </div>
      <div style={{ fontSize: 14, lineHeight: 1.6 }}>
        <div>Customer: {c.user_email}</div>
        <div>Our service ID: {c.service_id ?? '—'} · {c.service_name || 'service deleted'}</div>
        <div>
          Supplier service ID: <b>{c.supplier_service_id ?? '—'}</b>
          {c.supplier_service_id != null && <span style={{ color: '#1a7f37' }}> ✓ same ID sent to supplier</span>}
        </div>
        <div>Supplier order ID: <b>{c.provider_order_id ?? '—'}</b> {c.provider_name ? `· ${c.provider_name}` : ''}</div>
        <div>Customer paid: <b>{rupees(c.user_paid_paise)}</b> · Quantity {c.quantity}, undelivered {c.remains}</div>
        <div>Supplier base: {supplierAmount(c.supplier_base, c.provider_currency)}</div>
        <div>
          Supplier refunded: {supplierAmount(c.supplier_refund, c.provider_currency)}{' '}
          <span style={{ color: '#555' }}>({confirmedByTransaction ? 'confirmed by supplier transactions' : 'from order status'})</span>
        </div>
        <div style={{ fontSize: 16, marginTop: 4 }}>Suggested credit: <b>{rupees(c.suggested_paise)}</b></div>
        {!confirmedByTransaction && pending && (
          <div style={{ color: '#8a6d00', fontSize: 13 }}>Not yet confirmed. Import the supplier transaction list to confirm the amount.</div>
        )}
        {c.status === 'approved' && <div>Credited: <b>{rupees(c.credited_paise)}</b></div>}
      </div>

      {pending && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 12 }}>
          <label style={{ fontSize: 14 }}>
            Credit ₹{' '}
            <input
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              style={{ width: 110, fontSize: 16, padding: '6px 8px' }}
            />
          </label>
          <button className="btn btn-sm" disabled={busy} onClick={approve}>Approve</button>
          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={reject}>Reject</button>
        </div>
      )}
    </div>
  );
}

export default function RefundApprovals() {
  const toast = useToast();
  const [tab, setTab] = useState('pending');
  const [rows, setRows] = useState([]);
  const [providers, setProviders] = useState([]);
  const [providerId, setProviderId] = useState('');
  const [text, setText] = useState('');
  const [importing, setImporting] = useState(false);
  const [summary, setSummary] = useState(null);

  const load = async (status = tab) => {
    try {
      const out = await get(`/api/admin/refund-candidates?status=${status}`);
      setRows(out.candidates || []);
    } catch (e) { toast(e.message || 'Could not load candidates.', 'error'); }
  };

  useEffect(() => { load(tab); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [tab]);
  useEffect(() => {
    get('/api/admin/providers').then((d) => {
      const list = (d.providers || []).filter((p) => Number(p.active) === 1 && p.adapter !== 'demo');
      setProviders(list);
      if (list.length === 1) setProviderId(String(list[0].id));
    }).catch(() => {});
  }, []);

  const pickFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setText(await file.text());
  };

  const importList = async () => {
    if (!providerId) { toast('Choose the supplier first.', 'error'); return; }
    if (!text.trim()) { toast('Paste the transaction table or choose a CSV file.', 'error'); return; }
    setImporting(true);
    setSummary(null);
    try {
      const out = await post('/api/admin/refund-candidates/import', { provider_id: Number(providerId), text });
      setSummary(out);
      toast(`Imported ${out.inserted} new rows. Matched ${out.matched} refund(s).`, 'success');
      await load(tab);
    } catch (e) { toast(e.message || 'Import failed.', 'error'); }
    finally { setImporting(false); }
  };

  return (
    <div style={{ padding: 16, maxWidth: 900, margin: '0 auto', fontSize: 15 }}>
      <h2 style={{ marginTop: 0 }}>Partial refunds</h2>
      <p style={{ color: '#555', marginTop: 0 }}>
        When a supplier reports an order as partial or refunded, it appears here. Nothing is credited until you approve it.
      </p>

      <details style={{ border: '1px solid #d9d9d9', borderRadius: 12, padding: 12, marginBottom: 16 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Import supplier transactions</summary>
        <div style={{ marginTop: 12 }}>
          <p style={{ fontSize: 13, color: '#555', marginTop: 0 }}>
            Copy the supplier's Transactions table (with the header row) or upload its CSV export. Refund rows are matched to orders by supplier order ID.
          </p>
          <label style={{ display: 'block', marginBottom: 8 }}>
            Supplier{' '}
            <select value={providerId} onChange={(e) => setProviderId(e.target.value)} style={{ fontSize: 16, padding: 6, maxWidth: '100%' }}>
              <option value="">Choose…</option>
              {providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <input type="file" accept=".csv,.tsv,.txt" onChange={pickFile} style={{ marginBottom: 8, maxWidth: '100%' }} />
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={6}
            placeholder={'ID,Type,Amount,Date,Details\n14276436,addition,"₹ 128.05",2026-11-13 01:29:18,"Order 1017… Order Refund"'}
            style={{ width: '100%', boxSizing: 'border-box', fontSize: 16, padding: 8, fontFamily: 'monospace' }}
          />
          <div style={{ marginTop: 8 }}>
            <button className="btn btn-sm" disabled={importing} onClick={importList}>{importing ? 'Importing…' : 'Import'}</button>
          </div>
          {summary && (
            <div style={{ marginTop: 10, fontSize: 14 }}>
              Rows read: {summary.rows} · new: {summary.inserted} · refunds matched: {summary.matched}
              {summary.unmatched_supplier_orders?.length > 0 && (
                <div style={{ color: '#8a6d00' }}>No order found for supplier order(s): {summary.unmatched_supplier_orders.join(', ')}</div>
              )}
            </div>
          )}
        </div>
      </details>

      <div role="tablist" style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
        {TABS.map(([key, label]) => (
          <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? 'btn btn-sm' : 'btn btn-ghost btn-sm'} onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
      </div>

      {rows.length === 0 && <div style={{ color: '#555' }}>No {tab} candidates.</div>}
      {rows.map((c) => <Candidate key={c.id} c={c} onDecided={() => load(tab)} />)}
    </div>
  );
}
