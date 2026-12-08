import { useRef, useState } from 'react';
import { get, post } from '../../api.js';
import { StatusBadge, useToast } from '../../ui.jsx';

// One formatter for every timestamp on this page: the panel shows IST, and a
// recovered row has no created_at of its own, so its import time is the honest
// fallback (never "Unknown" when a date is actually known).
const istDate = (ms) => (ms ? `${new Date(Number(ms)).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST` : 'Unknown');
const blank = { service_name: '', service_id: '', provider_id: '', provider_service_id: '', provider_order_id: '', original_order_id: '', link: '', quantity: '', date: '', status: 'UNKNOWN', payment_method: 'UNKNOWN', evidence: '', status_evidence: '' };
export default function OrderRecovery() {
  const toast = useToast();
  const [email, setEmail] = useState('');
  const [result, setResult] = useState(null);
  const [form, setForm] = useState(blank);
  const [catalog, setCatalog] = useState([]);
  const [providers, setProviders] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [supplierServiceId, setSupplierServiceId] = useState('');
  const [editingId, setEditingId] = useState(null);
  const servicesFetched = useRef(false);
  const [fetchingServices, setFetchingServices] = useState(false);
  const matches = catalog.filter((service) => String(service.provider_service_id) === supplierServiceId.trim() || String(service.id) === supplierServiceId.trim());
  const selectService = (service, value) => {
    setForm((previous) => ({ ...previous, provider_service_id: value.trim(), service_id: service ? String(service.id) : '', provider_id: service ? String(service.provider_id) : '', service_name: service?.name || '' }));
  };
  const field = (name) => ({ value: form[name], onChange: (e) => setForm((v) => ({ ...v, [name]: e.target.value })) });
  const load = async (target) => {
    const d = await get(`/api/admin/order-recovery?email=${encodeURIComponent(target)}`);
    setResult(d);
  };
  const search = async (e) => {
    e.preventDefault(); if (busy) return; setBusy(true); setError(''); setResult(null); setForm(blank); setSupplierServiceId('');
    try {
      setEditingId(null);
      const [d, s, p] = await Promise.all([get(`/api/admin/order-recovery?email=${encodeURIComponent(email.trim())}`), get('/api/admin/order-recovery/services'), get('/api/admin/providers')]);
      let services = s.services;
      if (!servicesFetched.current) {
        setFetchingServices(true);
        const activeProviders = p.providers.filter((provider) => Number(provider.active) === 1 && provider.adapter !== 'demo');
        const fetched = await Promise.allSettled(activeProviders.map((provider) => post(`/api/admin/providers/${provider.id}/sync-services`, {})));
        services = (await get('/api/admin/order-recovery/services')).services;
        servicesFetched.current = fetched.every((response) => response.status === 'fulfilled');
        if (!servicesFetched.current) toast('Some suppliers could not refresh. Saved database services are still available.', 'error');
      }
      setResult(d); setCatalog(services); setProviders(p.providers);
    } catch (x) { setError(x.message); } finally { setBusy(false); setFetchingServices(false); }
  };
  const submit = async (e) => {
    e.preventDefault();
    if (busy || !result) return;
    if (!form.service_name.trim()) { setError('Choose a database service or enter the old service name.'); return; }
    if (!window.confirm(`Import this historical record for ${result.user.email}? No provider order or wallet change will occur.`)) return;
    setBusy(true); setError('');
    try {
      await post(editingId ? `/api/admin/order-recovery/${editingId}/edit` : '/api/admin/order-recovery', { ...form, email: result.user.email, ordered_at: form.date ? new Date(form.date).getTime() : null });
      setForm(blank); setSupplierServiceId(''); setEditingId(null); await load(result.user.email); toast('Order saved. Balance unchanged.', 'success');
    } catch (x) { setError(x.message); } finally { setBusy(false); }
  };
  const refill = async (row) => {
    if (busy || !window.confirm(`Request a REAL supplier refill for supplier order ${row.provider_order_id}? Check the original provider and service mapping first.`)) return;
    setBusy(true); setError('');
    try { await post(`/api/admin/order-recovery/${row.id}/refill`, { confirm: true }); toast('Supplier accepted the refill request. Order status is unchanged.', 'success'); }
    catch (x) { setError(x.message); }
    finally { try { await load(result.user.email); } catch (x) { setError(x.message); } setBusy(false); }
  };
  const input = (name, label, options = {}) => <div key={name}><label className="label" htmlFor={`recovery-${name}`}>{label}</label><input className="input" id={`recovery-${name}`} {...field(name)} {...options} /></div>;
  const edit = (row) => {
    let evidence;
    try { evidence = JSON.parse(row.evidence); } catch { evidence = { note: row.evidence }; }
    const date = row.ordered_at ? new Date(Number(row.ordered_at)) : null;
    const localDate = date ? new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
    setForm({ ...blank, ...Object.fromEntries(Object.keys(blank).map((key) => [key, row[key] ?? blank[key]])), date: localDate, evidence: evidence.note || '', status_evidence: evidence.status_evidence || '' });
    setSupplierServiceId(String(row.provider_service_id || row.service_id || ''));
    setEditingId(row.id); setError('');
    document.getElementById('recovery-service-lookup')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  const remove = async (row) => {
    if (busy || !window.confirm(`Remove REC-${row.id} from this user’s history?`)) return;
    setBusy(true); setError('');
    try {
      await post(`/api/admin/order-recovery/${row.id}/remove`, { confirm: true });
      if (editingId === row.id) { setEditingId(null); setForm(blank); setSupplierServiceId(''); }
      await load(result.user.email); toast('Recovered order removed.', 'success');
    } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  };
  return <>
    <h1 className="page-title">Restore an Order</h1>
    <p className="page-sub">Find the user, enter the supplier service ID, then save the old order. Their balance stays the same.</p>
    <form className="card flex" onSubmit={search} style={{ flexWrap: 'wrap', marginBottom: 20 }}>
      <label htmlFor="recovery-email">User email</label><input id="recovery-email" className="input" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} style={{ flex: 1, minWidth: 180 }} /><button className="btn btn-primary" disabled={busy}>Find user & orders</button>
    </form>
    {error && <div className="field-error" role="alert" style={{ marginBottom: 16 }}>{error}</div>}
    {fetchingServices && <p className="muted" role="status">Fetching latest service IDs from your suppliers…</p>}
    {result && <>
      <h2 className="card-title">{result.user.email} · {result.orders.length} recent orders</h2>
      <div className="table-wrap" style={{ marginBottom: 24 }}><table><thead><tr><th>Order</th><th>Service</th><th>Quantity</th><th>Status</th><th>Source</th><th>Date</th></tr></thead><tbody>{result.orders.map((o) => <tr key={o.id}><td>{o.order_ref}</td><td>{o.service_name}</td><td>{o.quantity ?? 'Unknown'}</td><td><StatusBadge status={o.status} /></td><td>{o.manually_imported ? 'Manually imported' : 'Current order'}</td><td>{istDate(o.created_at ?? o.imported_at)}</td></tr>)}</tbody></table></div>
      <form className="card" onSubmit={submit}>
        <h2 className="card-title">{editingId ? `Edit REC-${editingId}` : 'Restore old order'}</h2>
        <label className="label" htmlFor="recovery-service-lookup">Service from database</label>
        <input id="recovery-service-lookup" className="input" list="recovery-services" value={supplierServiceId} placeholder="Search or enter panel / supplier service ID" onChange={(event) => {
          const value = event.target.value;
          setSupplierServiceId(value);
          const found = catalog.filter((service) => String(service.provider_service_id) === value.trim() || String(service.id) === value.trim());
          selectService(found.length === 1 ? found[0] : null, value);
        }} />
        <datalist id="recovery-services">{catalog.map((service) => <option key={service.id} value={String(service.id)}>Panel #{service.id} · Supplier #{service.provider_service_id} · {service.name}</option>)}</datalist>
        {!form.service_id && <>{input('service_name', 'Old service name', { required: true, maxLength: 300 })}<p className="muted">If this old service is no longer in the database, enter its name to restore the record.</p><label className="label" htmlFor="recovery-old-provider">Original supplier (if known)</label><select id="recovery-old-provider" className="select" {...field('provider_id')}><option value="">Unknown</option>{providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.name}</option>)}</select></>}
        {matches.length > 1 && <div><label className="label" htmlFor="recovery-supplier-match">Which supplier?</label><select id="recovery-supplier-match" className="select" required value={form.service_id} onChange={(event) => selectService(matches.find((service) => String(service.id) === event.target.value), supplierServiceId)}><option value="">Choose supplier</option>{matches.map((service) => <option key={service.id} value={service.id}>{providers.find((provider) => provider.id === service.provider_id)?.name || `Supplier ${service.provider_id}`} · {service.name}</option>)}</select></div>}
        {form.service_id && <p role="status" className="muted"><b>{form.service_name}</b> · {providers.find((provider) => String(provider.id) === form.provider_id)?.name}</p>}
        <p className="muted">The service ID finds the service, not the original order. Add any old order details below if you have them.</p>
        <details style={{ marginTop: 16, marginBottom: 16 }}><summary style={{ cursor: 'pointer' }}>Optional order details</summary>
        <div className="grid grid-2">
          {input('original_order_id', 'Original panel order ID (optional)', { maxLength: 120 })}
          {input('provider_order_id', 'Original supplier order ID (optional)', { maxLength: 120 })}
          {input('link', 'Original link / username (optional)', { maxLength: 2000 })}
          {input('quantity', 'Original quantity (optional)', { type: 'number', min: 1, step: 1 })}
          {input('date', 'Original date and time (your browser timezone; optional)', { type: 'datetime-local' })}
          <div><label className="label" htmlFor="recovery-payment">Historical payment method</label><select id="recovery-payment" className="select" {...field('payment_method')}>{['UNKNOWN', 'UPI', 'CRYPTO', 'OTHER'].map((v) => <option key={v}>{v}</option>)}</select></div>
          <div><label className="label" htmlFor="recovery-status">Evidenced historical status</label><select id="recovery-status" className="select" {...field('status')}>{['UNKNOWN', 'PENDING', 'IN_PROGRESS', 'PARTIAL', 'COMPLETED', 'CANCELED', 'FAILED', 'REFUNDED'].map((v) => <option key={v}>{v}</option>)}</select></div>
          {form.status !== 'UNKNOWN' && input('status_evidence', 'Evidence for this status (required)', { required: true, maxLength: 1000 })}
        </div>
        </details>
        <label className="label" htmlFor="recovery-evidence">Proof / note</label><textarea id="recovery-evidence" className="input" rows={2} required maxLength={2000} {...field('evidence')} placeholder="Where did you find this old order? E.g. receipt or screenshot reference." />
        <button className="btn btn-primary" disabled={busy || !form.service_name.trim()} style={{ marginTop: 18 }}>{editingId ? 'Save changes' : 'Restore order'}</button>
        {editingId && <button type="button" className="btn btn-outline" disabled={busy} onClick={() => { setEditingId(null); setForm(blank); setSupplierServiceId(''); }}>Cancel edit</button>}
      </form>
      {!!result.recovered.length && <section className="card" style={{ marginTop: 20 }}><h2 className="card-title">Manage restored orders</h2>{result.recovered.map((row) => <div key={row.id} className="flex" style={{ flexWrap: 'wrap', gap: 12, marginBottom: 12 }}><span>REC-{row.id} · {row.service_name}</span><button type="button" className="btn btn-outline btn-sm" disabled={busy || row.refill_state !== 'NONE'} onClick={() => edit(row)}>Edit</button><button type="button" className="btn btn-outline btn-sm" disabled={busy || row.refill_state !== 'NONE'} onClick={() => remove(row)}>Remove</button></div>)}<p className="muted">Orders with a supplier refill request are locked.</p></section>}
      {!!result.recovered.length && <section className="card" style={{ marginTop: 20 }}><h2 className="card-title">Recovered records & refill eligibility</h2><p className="muted">A refill contacts the original provider. Importing never does. Missing mappings, missing original details, unsupported services and repeated/uncertain requests are blocked.</p>{result.recovered.map((o) => <div key={o.id} style={{ borderTop: '1px solid var(--border)', padding: '16px 0' }}><b>REC-{o.id} · {o.service_name}</b><p className="muted">Original panel ID: {o.original_order_id || 'Unknown'} · Supplier order ID: {o.provider_order_id || 'Unknown'} · Supplier service: {o.provider_service_id || 'Unknown'}</p><p className="muted">Imported by {o.imported_by_email} · {istDate(o.imported_at)} · Refill: {o.refill_state}</p><p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{(() => { try { const e = JSON.parse(o.evidence); return `${e.note}${e.status_evidence ? ` · Status evidence: ${e.status_evidence}` : ''}`; } catch { return o.evidence; } })()}</p>{o.can_refill && <button type="button" className="btn btn-outline btn-sm" disabled={busy} onClick={() => refill(o)}>Request supplier refill</button>}</div>)}</section>}
    </>}
  </>;
}
