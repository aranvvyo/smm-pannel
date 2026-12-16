import { useEffect, useState } from 'react';
import { get, post } from '../../api.js';
import { useToast, fmtInr, timeAgo, Modal, Empty, Icon, StatusBadge } from '../../ui.jsx';

export default function AdminUsers() {
  const toast = useToast();
  const [q, setQ] = useState('');
  const [users, setUsers] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [edit, setEdit] = useState(null); // {user, amount, mode}
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [togglingId, setTogglingId] = useState(null);
  const [detail, setDetail] = useState(null); // { user, data, tab, loading }

  const openDetail = async (u) => {
    setDetail({ user: u, data: null, tab: 'orders', loading: true });
    try {
      const data = await get(`/api/admin/users/${u.id}`);
      setDetail((d) => (d && d.user.id === u.id ? { ...d, data, loading: false } : d));
    } catch (x) { toast(x.message || 'Could not load this user.', 'error'); setDetail(null); }
  };

  const load = async (query = q) => {
    try {
      const d = await get(`/api/admin/users${query ? `?q=${encodeURIComponent(query)}` : ''}`);
      setUsers(d.users || []); setErr('');
    } catch (x) {
      setErr(x.message || 'Could not load users.');
    } finally { setLoaded(true); }
  };
  useEffect(() => { load(''); }, []);

  const search = (e) => { e.preventDefault(); load(q); };

  const adjust = async (e) => {
    e.preventDefault();
    const amt = Number(edit.amount);
    if (!Number.isFinite(amt) || amt === 0) { toast('Enter a non-zero amount.', 'error'); return; }
    setBusy(true);
    try {
      await post(`/api/admin/users/${edit.user.id}/balance`, { amount: amt });
      toast(`Balance ${amt > 0 ? 'credited' : 'debited'}.`, 'success');
      setEdit(null);
      load(q);
    } catch (x) { toast(x.message, 'error'); } finally { setBusy(false); }
  };

  const toggle = async (u, kind) => {
    if (togglingId) return;
    const isBan = kind === 'ban';
    const confirmed = window.confirm(isBan
      ? `Ban ${u.email}? Their sessions are killed instantly. No warning is sent.`
      : (u.no_profit !== 1 ? `Add ${u.email} to the favourite list?` : `Remove ${u.email} from the favourite list?`));
    if (!confirmed) return;
    setTogglingId(u.id);
    try {
      await post(`/api/admin/users/${u.id}/${isBan ? 'ban' : 'no-profit'}`, isBan ? { banned: u.status !== 'banned' } : { enabled: u.no_profit !== 1 });
      toast(isBan ? (u.status !== 'banned' ? `Banned ${u.email}` : `Unbanned ${u.email}`)
        : (u.no_profit !== 1 ? 'Added to favourite list' : 'Removed from favourite list'), 'success');
      load(q);
    } catch (x) { toast(x.message, 'error'); } finally { setTogglingId(null); }
  };

  return (
    <>
      <h1 className="page-title">Users</h1>
      <p className="page-sub">{loaded ? `${users.length} client accounts` : ''}</p>

      <form onSubmit={search} className="flex mb" style={{ marginBottom: 18 }}>
        <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by email or name…" style={{ maxWidth: 360 }} />
        <button className="btn btn-outline">Search</button>
      </form>

      {err && <div className="field-error" style={{ margin: '12px 0' }}>{err}</div>}
      {loaded && users.length === 0 ? (
        <div className="card"><Empty icon="users" text="No users found." /></div>
      ) : (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table>
              <thead>
                <tr><th>User</th><th>Balance</th><th>Spend</th><th>Orders</th><th>Profit</th><th>Tags</th><th>Joined</th><th>Actions</th></tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id}>
                    <td>
                      <b>{u.name || '—'}</b>
                      <div className="faint" style={{ fontSize: '0.8rem' }}>{u.email}</div>
                    </td>
                    <td>{fmtInr(u.wallet_balance)}</td>
                    <td>{fmtInr(u.total_spent_inr)}</td>
                    <td>{u.order_count}</td>
                    <td className="mono" style={{ color: 'var(--success)' }}>{fmtInr(u.profit_inr)}</td>
                    <td>
                      <div className="flex wrap">
                        {u.no_profit === 1 && <span className="badge badge-b"><Icon name="star" size={11} style={{ verticalAlign: '-1px' }} /> No-profit</span>}
                        {u.status === 'banned' && <span className="badge badge-danger">Banned</span>}
                        {u.status === 'active' && <span className="badge badge-success">Active</span>}
                      </div>
                    </td>
                    <td className="faint">{timeAgo(u.created_at)}</td>
                    <td>
                      <div className="flex">
                        <button className="btn btn-ghost btn-sm" onClick={() => openDetail(u)}>Orders &amp; deposits</button>
                        <button className="btn btn-ghost btn-sm" onClick={() => setEdit({ user: u, amount: '', mode: '' })}>Balance</button>
                        <button className="btn btn-ghost btn-sm" onClick={() => toggle(u, 'ban')}>
                          {u.status === 'banned' ? 'Unban' : 'Ban'}
                        </button>
                        {u.no_profit !== 1
                          ? <button className="btn btn-ghost btn-sm" onClick={() => toggle(u, 'no-profit')} title="Add to owner's favourite list (0% markup)"><Icon name="star" size={15} /></button>
                          : <button className="btn btn-ghost btn-sm" onClick={() => toggle(u, 'no-profit')} title="Remove from favourite list (no notification to user)"><Icon name="ban" size={15} /></button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {detail && (
        <Modal onClose={() => setDetail(null)} title={`${detail.user.name || detail.user.email}`}>
          <div className="faint" style={{ fontSize: '0.85rem', marginBottom: 10, overflowWrap: 'anywhere' }}>
            {detail.user.email} · balance {fmtInr(detail.user.wallet_balance)}
            {detail.data && ` · ${detail.data.totals.n} orders · ${fmtInr(detail.data.totals.spent)} spent`}
          </div>
          <div className="flex wrap" style={{ gap: 8, marginBottom: 12 }}>
            {[['orders', 'Orders'], ['deposits', 'Deposits'], ['wallet', 'Wallet history']].map(([k, label]) => (
              <button key={k} type="button" className={`btn btn-sm ${detail.tab === k ? '' : 'btn-outline'}`} onClick={() => setDetail({ ...detail, tab: k })}>{label}</button>
            ))}
          </div>
          {detail.loading || !detail.data ? <div className="faint">Loading…</div> : (
            <div className="table-wrap" style={{ maxHeight: '55vh', overflow: 'auto' }}>
              {detail.tab === 'orders' && (detail.data.orders.length === 0 ? <div className="faint" style={{ padding: 12 }}>No orders yet.</div> : (
                <table><thead><tr><th>Order</th><th>Service</th><th>Qty</th><th>Paid</th><th>Status</th><th>When</th></tr></thead>
                  <tbody>{detail.data.orders.map((o) => (
                    <tr key={o.id}><td className="mono">{o.order_ref}</td><td>{o.service_name || 'Service removed'}</td><td>{o.quantity}</td>
                      <td>{fmtInr(Number(o.price_inr) - Number(o.discount_inr || 0))}</td><td><StatusBadge status={o.status} /></td><td className="faint">{timeAgo(o.created_at)}</td></tr>
                  ))}</tbody></table>
              ))}
              {detail.tab === 'deposits' && ((detail.data.deposits.length + detail.data.inr_deposits.length) === 0 ? <div className="faint" style={{ padding: 12 }}>No deposits yet.</div> : (
                <table><thead><tr><th>Type</th><th>Amount</th><th>Credit</th><th>Status</th><th>When</th></tr></thead>
                  <tbody>
                    {detail.data.inr_deposits.map((d) => (
                      <tr key={`i${d.id}`}><td>INR (UPI)</td><td>{fmtInr(d.total_paise)}</td><td>{fmtInr(d.credit_paise)}</td><td>{d.status}</td><td className="faint">{timeAgo(d.created_at)}</td></tr>
                    ))}
                    {detail.data.deposits.map((d) => (
                      <tr key={`c${d.id}`}><td>Crypto {String(d.currency).replace('_', ' ')}</td><td>${(Number(d.amount_usd) / 100).toFixed(2)}</td><td>{fmtInr(d.amount_inr)}</td><td>{d.status}</td><td className="faint">{timeAgo(d.created_at)}</td></tr>
                    ))}
                  </tbody></table>
              ))}
              {detail.tab === 'wallet' && (detail.data.transactions.length === 0 ? <div className="faint" style={{ padding: 12 }}>No wallet activity.</div> : (
                <table><thead><tr><th>Type</th><th>Amount</th><th>Balance after</th><th>When</th></tr></thead>
                  <tbody>{detail.data.transactions.map((t) => (
                    <tr key={t.id}><td>{t.type}</td><td>{fmtInr(t.amount_inr)}</td><td>{fmtInr(t.balance_after)}</td><td className="faint">{timeAgo(t.created_at)}</td></tr>
                  ))}</tbody></table>
              ))}
            </div>
          )}
        </Modal>
      )}

      {edit && (
        <Modal onClose={() => setEdit(null)} title={`Adjust balance — ${edit.user.email}`}>
          <div className="muted" style={{ fontSize: '0.9rem', marginBottom: 12 }}>
            Current balance: <b style={{ color: 'var(--text)' }}>{fmtInr(edit.user.wallet_balance)}</b>
          </div>
          <form onSubmit={adjust}>
            <label className="label">Amount (INR, signed)</label>
            <input className="input" type="number" step="any" value={edit.amount}
              onChange={(e) => setEdit({ ...edit, amount: e.target.value })}
              placeholder="e.g. 500 or -100" autoFocus />
            <p className="faint" style={{ fontSize: '0.82rem', marginTop: 6 }}>Positive adds funds, negative deducts. A ledger entry is recorded either way.</p>
            <div className="flex" style={{ justifyContent: 'flex-end', gap: 10, marginTop: 18 }}>
              <button type="button" className="btn btn-ghost" onClick={() => setEdit(null)}>Cancel</button>
              <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Apply'}</button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}