import { useEffect, useRef, useState } from 'react';
import { get, post } from '../../api.js';
import { useToast, dateStr, Empty } from '../../ui.jsx';

const TS = {
  open: ['Open', 'badge-info'],
  pending: ['Waiting visitor', 'badge-warn'],
  closed: ['Closed', 'badge-muted'],
};

export default function AdminTickets() {
  const toast = useToast();
  const [tickets, setTickets] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [status, setStatus] = useState('ALL');
  const [expanded, setExpanded] = useState(null);
  // Drafts are per ticket: typing a reply for one must never appear in another.
  const [drafts, setDrafts] = useState({});
  const [busy, setBusy] = useState(false);

  const [err, setErr] = useState('');
  const reqId = useRef(0);
  // Each filter change gets a number; only the newest answer is shown, so a slow
  // response for an old filter can never overwrite the list the admin picked.
  const load = async (st = status) => {
    const id = ++reqId.current;
    try {
      const d = await get(`/api/admin/tickets?status=${st}`);
      if (id !== reqId.current) return;
      setTickets(d.tickets || []); setErr('');
    } catch (x) {
      if (id === reqId.current) setErr(x.message || 'Could not load tickets.');
    } finally {
      if (id === reqId.current) setLoaded(true);
    }
  };
  useEffect(() => { load('ALL'); }, []);
  const setSt = (s) => { setStatus(s); load(s); };

  const sendReply = async (t) => {
    const body = (drafts[t.id] || '').trim();
    if (!body) return;
    setBusy(true);
    try {
      const d = await post(`/api/admin/tickets/${t.id}/reply`, { body });
      setTickets((cur) => cur.map((x) => (x.id === t.id ? d.ticket : x)));
      setDrafts((cur) => ({ ...cur, [t.id]: '' }));
      toast('Reply sent.', 'success');
    } catch (x) { toast(x.message, 'error'); } finally { setBusy(false); }
  };

  const setTicketStatus = async (t, st) => {
    try {
      const d = await post(`/api/admin/tickets/${t.id}/status`, { status: st });
      setTickets((cur) => cur.map((x) => (x.id === t.id ? d.ticket : x)));
      toast(`Ticket marked ${st}.`, 'success');
    } catch (x) { toast(x.message, 'error'); }
  };

  return (
    <>
      <h1 className="page-title">Support Tickets</h1>
      <p className="page-sub">Reply to your clients — they’re notified instantly in the panel.</p>

      <div className="filter-chips">
        {['ALL', 'open', 'pending', 'closed'].map((s) => (
          <button key={s} className={`chip ${status === s ? 'active' : ''}`} onClick={() => setSt(s)}>
            {s === 'ALL' ? 'All' : (TS[s] || [s])[0]}
          </button>
        ))}
      </div>

      {err && <div className="field-error" style={{ margin: '12px 0' }}>{err}</div>}
      {!loaded ? (
        <div className="card"><div className="faint">Loading tickets…</div></div>
      ) : tickets.length === 0 ? (
        <div className="card"><Empty icon="ticket" text="No tickets." /></div>
      ) : tickets.map((t) => (
        <div key={t.id} className="card mb" style={{ padding: 0, overflow: 'hidden' }}>
          <button onClick={() => setExpanded(expanded === t.id ? null : t.id)} className="flex between"
            style={{ width: '100%', padding: '14px 18px', background: 'none', border: 'none', color: 'var(--text)', cursor: 'pointer', textAlign: 'left' }}>
            <div>
              <b>{t.subject}</b>
              <div className="faint" style={{ fontSize: '0.82rem' }}>
                {t.email}{t.order_ref ? ` · order ${t.order_ref}` : ''} · {dateStr(t.created_at)} · {t.replies.length} replies
              </div>
            </div>
            <div className="flex">
              <span className={`badge ${(TS[t.status] || [t.status, 'badge-muted'])[1]}`}>{(TS[t.status] || [t.status])[0]}</span>
            </div>
          </button>

          {expanded === t.id && (
            <div style={{ padding: '4px 18px 18px', borderTop: '1px solid var(--border-soft)' }}>
              {t.replies.map((r) => (
                <div key={r.id} className="mt">
                  <div className="flex between" style={{ marginBottom: 2 }}>
                    <span className={`badge ${r.sender_role === 'admin' ? 'badge-b' : 'badge-muted'}`}>
                      {r.sender_role === 'admin' ? 'Admin' : t.email}
                    </span>
                    <span className="faint" style={{ fontSize: '0.78rem' }}>{dateStr(r.created_at)}</span>
                  </div>
                  <div className="muted" style={{ whiteSpace: 'pre-wrap' }}>{r.body}</div>
                </div>
              ))}

              {t.status !== 'closed' && (
                <div className="flex wrap mt" style={{ marginTop: 16 }}>
                  <textarea className="textarea" rows={3} style={{ flex: '1 1 220px', minWidth: 0 }}
                    value={drafts[t.id] || ''} onChange={(e) => setDrafts({ ...drafts, [t.id]: e.target.value })}
                    placeholder="Write a reply…" />
                  <button className="btn btn-primary" disabled={busy || !(drafts[t.id] || '').trim()} onClick={() => sendReply(t)}>Send</button>
                </div>
              )}

              <div className="flex mt" style={{ marginTop: 14, gap: 8 }}>
                {t.status !== 'open' && <button className="btn btn-outline btn-sm" onClick={() => setTicketStatus(t, 'open')}>Mark open</button>}
                {t.status !== 'pending' && <button className="btn btn-outline btn-sm" onClick={() => setTicketStatus(t, 'pending')}>Mark waiting</button>}
                {t.status !== 'closed' && <button className="btn btn-danger btn-sm" onClick={() => setTicketStatus(t, 'closed')}>Close</button>}
              </div>
            </div>
          )}
        </div>
      ))}
    </>
  );
}