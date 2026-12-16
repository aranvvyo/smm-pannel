import { useEffect, useRef, useState } from 'react';
import { get, post, put } from '../../api.js';
import { useToast, timeAgo, fmtUsd, Icon, Modal } from '../../ui.jsx';

// Admin/Owner-only crypto withdrawal. Addresses are saved ONCE per currency and
// the withdrawal flow never asks for one again. Real Apirone transfers only —
// no simulation, no fabricated hashes. The gateway transfer key never leaves
// the server; the typed CONFIRM is a confirmation of intent, not a password.
// Top four coins only (matches config.topCryptos on the server).
const CUR = {
  LTC:        { label: 'Litecoin',     short: 'LTC',  net: 'Litecoin',  decimals: 8 },
  BTC:        { label: 'Bitcoin',      short: 'BTC',  net: 'Bitcoin',   decimals: 8 },
  TRC20_USDT: { label: 'USDT (TRC20)', short: 'USDT', net: 'TRC20',     decimals: 6 },
  BEP20_USDT: { label: 'USDT (BEP20)', short: 'USDT', net: 'BEP20',     decimals: 18 },
};
// Requested network that the official Apirone API does not document — surfaced
// honestly instead of inventing a network code (never disabled silently).
const UNSUPPORTED = [
  { id: 'POLYGON_USDT', label: 'USDT (Polygon)', short: 'USDT', net: 'Polygon',
    reason: 'No usdt@matic code exists in the official Apirone v2 API' },
];

const coinOf = (minor, dec) => (Number(minor || 0) / Math.pow(10, dec)).toLocaleString('en-US', { maximumFractionDigits: dec });
// EVM addresses are case-insensitive (the server stores them lowercase), so a
// checksum-cased default must still count as the same address.
const sameAddr = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
const maskAddr = (a) => { a = String(a || ''); return a.length <= 12 ? a : `${a.slice(0, 6)}…${a.slice(-4)}`; };
// "Sent" means the gateway accepted the transfer. On-chain confirmation is not
// verified here, so it is not labelled "Completed".
const STATUS = {
  sent: ['Sent to gateway', 'badge-success'],
  pending: ['Pending', 'badge-warn'],
  failed: ['Failed — nothing sent', 'badge-danger'],
  unknown: ['Unknown — do not retry, verify on gateway', 'badge-danger'],
};

export default function AdminWithdraw() {
  const toast = useToast();
  const [configured, setConfigured] = useState(false);
  const [balances, setBalances] = useState({});
  const [usd, setUsd] = useState({});               // coin → USD cents (null when unpriced)
  const [sweepAll, setSweepAll] = useState(false); // "withdraw all" dialog
  const [sweepText, setSweepText] = useState('');
  const [sweepBusy, setSweepBusy] = useState(false);
  const [sweepLog, setSweepLog] = useState(null);  // per-coin outcome after a run
  const [balFail, setBalFail] = useState([]);
  const [addresses, setAddresses] = useState({}); // currency → { address, network }
  const [history, setHistory] = useState([]);
  const [defaults, setDefaults] = useState({}); // owner's default destinations (prefill only)
  const [updatedAt, setUpdatedAt] = useState(null);

  // Review & confirm modal (per-currency withdraw).
  const [review, setReview] = useState(null);       // currency id
  const [est, setEst] = useState(null);             // estimate response
  const [estBusy, setEstBusy] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const [idemKey, setIdemKey] = useState('');

  // Manage-saved-addresses modal.
  const [addrModal, setAddrModal] = useState(false);
  const [drafts, setDrafts] = useState({});
  const [replacing, setReplacing] = useState({});   // currency → checkbox (replace)
  const [addrBusy, setAddrBusy] = useState(false);

  const [loadErr, setLoadErr] = useState('');
  const [balErr, setBalErr] = useState('');   // balance refresh problem, never a silent freeze
  const [rowErr, setRowErr] = useState({}); // currency → last save error shown on that row

  // Saved addresses come from their own request, so a problem with the history
  // query can never hide them. Drafts show the saved address, else the default.
  const applyAddresses = (list, defs) => {
    const savedMap = Object.fromEntries((list || []).map((a) => [a.currency, a.address]));
    setAddresses(Object.fromEntries((list || []).map((a) => [a.currency, a])));
    setDrafts(Object.fromEntries(Object.keys(CUR).map((id) => [id, savedMap[id] || (defs || {})[id] || ''])));
  };

  const load = async () => {
    setLoadErr('');
    let defs = {};
    try {
      const d = await get('/api/admin/withdrawals');
      setConfigured(d.configured);
      setHistory(d.withdrawals || []);
      defs = d.defaults || {};
      setDefaults(defs);
    } catch (x) {
      setLoadErr(`Could not load withdrawal data: ${x.message || 'unknown error'}`);
    }
    try {
      const a = await get('/api/admin/withdrawals/addresses');
      setDefaults(a.defaults || defs);
      applyAddresses(a.addresses, a.defaults || defs);
    } catch (x) {
      setLoadErr((prev) => prev || `Could not load saved addresses: ${x.message || 'unknown error'}`);
    }
  };

  // One balance request at a time. A currency whose read fails keeps its last
  // known balance (so the Withdraw button does not switch off on a transient
  // error); a currency never read successfully stays blank, never a made-up number.
  const balInFlight = useRef(false);
  const reloadBalances = async () => {
    if (balInFlight.current) return;
    balInFlight.current = true;
    try {
      const b = await get('/api/admin/withdrawals/balances');
      const fresh = b.balances || {};
      setBalances((prev) => {
        const next = { ...prev };
        for (const [k, v] of Object.entries(fresh)) if (v != null) next[k] = v;
        return next;
      });
      setBalFail(b.failures || []);
      setUsd((prev) => ({ ...prev, ...(b.usd || {}) }));
      setUpdatedAt(new Date());
      setBalErr('');
    } catch {
      // Keep the last known balances, but never let the page imply they are current.
      setBalErr('Could not refresh balances — showing the last known values.');
    } finally {
      balInFlight.current = false;
    }
  };

  // Live balances: refresh every 30 seconds while Apirone is configured.
  useEffect(() => {
    if (!configured) return undefined;
    const t = setInterval(reloadBalances, 30000);
    return () => clearInterval(t);
  }, [configured]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load(); reloadBalances(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Fresh idempotency key per withdraw intent (regenerated when the modal
  // re-opens) so a double-click can never double-pay.
  useEffect(() => { if (review) setIdemKey(crypto.randomUUID()); }, [review]);

  const openWithdraw = async (currency) => {
    if (!configured) { toast('Configure Apirone credentials in Settings first.', 'error'); return; }
    if (!addresses[currency]) { toast(`Save a ${CUR[currency].label} address first (Manage Saved Addresses).`, 'warn'); setAddrModal(true); return; }
    setReview(currency); setConfirmText(''); setEst(null);
  };

  // Fetch the official fee estimation BEFORE anything is sent (never executes).
  const runEstimate = async (currency) => {
    setEstBusy(true);
    try {
      const d = await post('/api/admin/withdrawals/estimate', { currency, mode: 'sweep', fee: 'normal', subtract_fee: true });
      setEst(d);
    } catch (x) { setEst(null); toast(x.message, 'error'); } finally { setEstBusy(false); }
  };

  // Sweep each eligible coin one after another. Every request goes through the same
  // server guards as the single-coin button (saved address, confirmation, idempotency).
  const runSweepAll = async (ids) => {
    if (sweepText !== 'CONFIRM ALL' || ids.length === 0) return;
    setSweepBusy(true);
    const log = [];
    for (const id of ids) {
      try {
        const d = await post('/api/admin/withdrawals', {
          currency: id, mode: 'sweep', fee: 'normal', subtract_fee: true,
          confirmed: true, idempotency_key: crypto.randomUUID(),
        });
        log.push({ id, ok: true, ref: d?.withdrawal?.transfer_ref });
      } catch (x) {
        log.push({ id, ok: false, message: x.message || 'failed' });
      }
      setSweepLog([...log]);
    }
    setSweepBusy(false);
    setSweepText('');
    const sent = log.filter((l) => l.ok).length;
    toast(`${sent} of ${ids.length} withdrawal${ids.length === 1 ? '' : 's'} sent. Check the log below.`, sent === ids.length ? 'success' : 'warn');
    load(); reloadBalances();
  };

  const submit = async () => {
    if (!review) return;
    if (confirmText !== 'CONFIRM') { toast('You must type CONFIRM before anything is sent.', 'error'); return; }
    setBusy(true);
    try {
      const d = await post('/api/admin/withdrawals', {
        currency: review, mode: 'sweep', fee: 'normal', subtract_fee: true,
        confirmed: true, idempotency_key: idemKey,
      });
      const w = d?.withdrawal || {};
      toast(`Withdrawal submitted — gateway id ${w.transfer_ref || '…'}${w.tx_hash ? ` · tx ${w.tx_hash}` : ''}`, 'success');
      setReview(null); setConfirmText(''); setEst(null);
      load(); reloadBalances();
    } catch (x) {
      if (x.code === 'DUPLICATE') { toast(x.message || 'Already submitted — nothing duplicated.', 'warn'); setReview(null); }
      else toast(x.message, 'error');
    } finally { setBusy(false); }
  };

  const saveAddress = async (currency) => {
    const a = CUR[currency];
    const address = String(drafts[currency] || '').trim();
    if (!address) { setRowErr({ ...rowErr, [currency]: 'Enter an address.' }); return; }
    setAddrBusy(true);
    setRowErr({ ...rowErr, [currency]: '' });
    try {
      await put(`/api/admin/withdrawals/addresses/${currency}`, {
        address,
        confirm_replace: replacing[currency] === true,
      });
      toast(`${a.label} address saved.`, 'success');
      const d = await get('/api/admin/withdrawals/addresses');
      applyAddresses(d.addresses, d.defaults || defaults);
    } catch (x) {
      const msg = x.code === 'ADDRESS_REPLACE_CONFIRM'
        ? 'That network already has an address — tick “replace” to swap it.'
        : `Not saved: ${x.message || 'unknown error'}`;
      setRowErr((e) => ({ ...e, [currency]: msg }));
      toast(msg, 'error');
    } finally { setAddrBusy(false); }
  };

  const c = (id) => CUR[id] || { short: id, decimals: 8 };

  // Why a coin cannot be withdrawn right now (null = it can). The button is never dead:
  // it always answers, and each row says in words what is missing.
  const whyNot = (id) => {
    if (!configured) return 'Apirone is not configured. Add the account ID and transfer key in Settings.';
    if (!addresses[id]) return `Save a ${c(id).label} address first (Manage Saved Addresses).`;
    const bal = balances[id];
    if (bal == null) return balFail.includes(id) ? `The ${c(id).short} balance could not be read from Apirone. Press Refresh balances.` : 'Balance not loaded yet. Press Refresh balances.';
    if (!(bal > 0)) return `The ${c(id).short} balance is 0, so there is nothing to withdraw.`;
    return null;
  };

  return (
    <>
      <h1 className="page-title">Wallet / Withdraw</h1>
      <p className="page-sub">
        Real Apirone balances and owner-only withdrawals. Addresses are saved once per network;
        the gateway transfer key never leaves the server.
      </p>

      <div className="flex wrap" style={{ gap: 10, marginBottom: 18 }}>
        <button className="btn btn-outline btn-sm" onClick={() => setAddrModal(true)}>
          <Icon name="edit" size={14} stroke={2} /> Manage Saved Addresses
        </button>
        <button className="btn btn-outline btn-sm" onClick={() => { load(); reloadBalances(); }}>
          <Icon name="refresh" size={14} stroke={2} /> Refresh balances
        </button>
        {configured && (
          <button className="btn btn-danger btn-sm" onClick={() => { setSweepText(''); setSweepLog(null); setSweepAll(true); }}>
            <Icon name="send" size={14} stroke={2} /> Withdraw all to saved addresses
          </button>
        )}
        {configured && (
          <span className="faint" style={{ fontSize: '0.8rem', alignSelf: 'center' }}>
            Live · every 30s{updatedAt ? ` · updated ${updatedAt.toLocaleTimeString('en-IN')}` : ''}
          </span>
        )}
        {balErr && (
          <span className="badge badge-warn" style={{ alignSelf: 'center', fontSize: '0.72rem' }}>{balErr}</span>
        )}
        {loadErr && (
          <div className="field-error" style={{ width: '100%' }}>{loadErr}</div>
        )}
        {!configured && (
          <span className="badge badge-warn">Apirone not configured — withdrawals disabled (no fakes)</span>
        )}
      </div>

      {/* ===== Holdings in USD — which coin holds the most value ===== */}
      <UsdChart ids={Object.keys(CUR)} usd={usd} />

      {/* ===== WALLET — real balances, saved address, Withdraw ===== */}
      <div className="card" style={{ marginBottom: 20, padding: 0, overflow: 'hidden' }}>
        <div className="row-label" style={{ padding: '14px 18px', borderBottom: '1px solid var(--border-soft)' }}>
          <Icon name="wallet" size={16} style={{ verticalAlign: '-3px', marginRight: 6 }} /> Wallet
        </div>
        <div className="table-wrap" style={{ border: 'none' }}>
          <table>
            <thead><tr><th>Currency / network</th><th>Balance</th><th>Saved address</th><th /></tr></thead>
            <tbody>
              {Object.keys(CUR).map((id) => {
                const w = c(id);
                const bal = balances[id];
                const saved = addresses[id];
                const unreachable = !configured || (bal == null);
                return (
                  <tr key={id}>
                    <td>
                      <b>{w.label}</b>
                      <div className="faint" style={{ fontSize: '0.78rem' }}>{w.net}</div>
                    </td>
                    <td className="mono">
                      {unreachable ? <span className="faint">—</span> : `${coinOf(bal, w.decimals)} ${w.short}`}
                      {balFail.includes(id) && <span className="faint" style={{ fontSize: '0.75rem', marginLeft: 6 }}>(unavailable)</span>}
                    </td>
                    <td>
                      {saved ? (
                        <code className="mono" style={{ fontSize: '0.78rem', wordBreak: 'break-all' }} title={saved.address}>
                          {maskAddr(saved.address)}
                        </code>
                      ) : (
                        <span className="faint" style={{ fontSize: '0.8rem' }}>No address saved</span>
                      )}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button className="btn btn-primary btn-sm" aria-disabled={!!whyNot(id)}
                        style={whyNot(id) ? { opacity: 0.55 } : undefined}
                        onClick={() => { const why = whyNot(id); if (why) { toast(why, 'warn'); return; } openWithdraw(id); }}>
                        <Icon name="send" size={14} stroke={2.2} /> Withdraw
                      </button>
                      {whyNot(id) && <div className="faint" style={{ fontSize: '0.72rem', marginTop: 4, maxWidth: 220, marginLeft: 'auto' }}>{whyNot(id).split('. ')[0].replace(/\.$/, '')}</div>}
                    </td>
                  </tr>
                );
              })}
              {UNSUPPORTED.map((u) => (
                <tr key={u.id}>
                  <td>
                    <span style={{ opacity: 0.6 }}>{u.label}</span>
                    <div className="faint" style={{ fontSize: '0.78rem' }}>{u.net}</div>
                  </td>
                  <td colSpan={2}>
                    <span className="faint" style={{ fontSize: '0.8rem' }} title={u.reason}>
                      Not available — {u.reason}.
                    </span>
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <button className="btn btn-sm" disabled title={u.reason}>Withdraw</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* ===== Withdrawal history ===== */}
      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        <div className="row-label" style={{ padding: '14px 18px', borderBottom: '1px solid var(--border-soft)' }}>
          <Icon name="clock" size={16} style={{ verticalAlign: '-3px', marginRight: 6 }} /> Withdrawal history
        </div>
        {history.length === 0 ? (
          <div className="empty" style={{ padding: 28 }}>
            <div className="empty-icon"><Icon name="send" size={30} stroke={1.4} /></div>
            <div className="empty-text">No withdrawals yet</div>
            <div className="empty-sub">Every transfer — sent or failed — is recorded here for audit.</div>
          </div>
        ) : (
          <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table>
              <thead>
                <tr><th>Currency</th><th>Amount</th><th>Destination</th><th>Fee</th><th>Status</th><th>Ref / Tx</th><th>Created</th><th>Completed</th></tr>
              </thead>
              <tbody>
                {history.map((w) => {
                  const wc = c(w.currency);
                  const [stLabel, stCls] = STATUS[w.status] || [w.status, 'badge-muted'];
                  return (
                    <tr key={w.id}>
                      <td>
                        <b>{wc.short}</b>
                        <div className="faint" style={{ fontSize: '0.75rem' }}>{w.network || wc.net || w.currency}</div>
                      </td>
                      <td>
                        <span className="mono">{w.mode === 'sweep' ? `100% (${coinOf(w.amount_minor, wc.decimals)} ${wc.short})` : `${coinOf(w.amount_minor, wc.decimals)} ${wc.short}`}</span>
                        {w.amount_usd ? <div className="faint" style={{ fontSize: '0.75rem' }}>≈ {fmtUsd(w.amount_usd / 100)}</div> : null}
                      </td>
                      <td><code className="mono faint" style={{ fontSize: '0.78rem' }}>{w.address_masked || maskAddr(w.address)}</code></td>
                      <td className="mono faint" style={{ fontSize: '0.8rem' }}>{w.fee}</td>
                      <td><span className={`badge ${stCls}`}><span className="dot" style={{ background: w.status === 'sent' ? 'var(--success)' : w.status === 'failed' ? 'var(--danger)' : 'var(--warn)' }} />{stLabel}</span></td>
                      <td className="mono faint" style={{ fontSize: '0.75rem', maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                        title={`ref ${w.transfer_ref || '—'}${w.tx_hash ? `\ntx ${w.tx_hash}` : ''}`}>
                        {w.tx_hash ? <>tx {w.tx_hash.slice(0, 14)}…</> : (w.transfer_ref ? `ref ${w.transfer_ref}` : '—')}
                      </td>
                      <td className="faint">{timeAgo(w.created_at)}</td>
                      <td className="faint">{w.executed_at ? timeAgo(w.executed_at) : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {history.some((w) => w.status === 'failed' && w.error) && (
          <div style={{ padding: '12px 18px' }}>
            {history.filter((w) => w.status === 'failed' && w.error).slice(0, 5).map((w) => (
              <div key={w.id} className="faint" style={{ fontSize: '0.8rem', marginBottom: 4 }}>
                <b>#{w.id}</b> {w.error}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ===== Withdraw all → one confirmation for every eligible coin ===== */}
      {sweepAll && (() => {
        const plan = Object.keys(CUR).map((id) => {
          const hasAddr = !!addresses[id];
          const bal = balances[id];
          const reason = !hasAddr ? 'No saved address' : bal == null ? 'Balance unavailable' : bal <= 0 ? 'Empty' : null;
          return { id, label: c(id).label, short: c(id).short, bal, hasAddr, reason, addr: addresses[id]?.address };
        });
        const eligible = plan.filter((p) => !p.reason);
        return (
          <Modal onClose={() => !sweepBusy && setSweepAll(false)} title="Withdraw all to saved addresses">
            <p className="muted" style={{ fontSize: '0.9rem', marginTop: 0 }}>
              Each coin with a saved address and a balance is swept to that address. Network fees are taken from each amount.
              Nothing is sent until you type CONFIRM ALL.
            </p>
            <div className="stack" style={{ gap: 8 }}>
              {plan.map((p) => (
                <div key={p.id} className="flex between wrap" style={{ gap: 8, fontSize: '0.88rem', padding: '8px 10px', border: '1px solid var(--border-soft)', borderRadius: 10 }}>
                  <span><b>{p.short}</b> <span className="faint">{p.label}</span></span>
                  <span className="mono">{p.reason ? <span className="faint">{p.reason}</span> : `${coinOf(p.bal, c(p.id).decimals)} → ${maskAddr(p.addr)}`}</span>
                </div>
              ))}
            </div>
            {sweepLog && (
              <div className="stack" style={{ gap: 6, marginTop: 12 }}>
                {sweepLog.map((l) => (
                  <div key={l.id} className="faint" style={{ fontSize: '0.85rem' }}>
                    <b>{c(l.id).short}</b>: {l.ok ? `sent (gateway id ${l.ref || '…'})` : `not sent: ${l.message}`}
                  </div>
                ))}
              </div>
            )}
            <label className="label" style={{ marginTop: 14 }}>Type <b className="mono">CONFIRM ALL</b> to enable the button</label>
            <input className="input mono" value={sweepText} onChange={(e) => setSweepText(e.target.value)}
              placeholder="CONFIRM ALL" autoCapitalize="characters" autoComplete="off" disabled={sweepBusy} />
            <div className="flex" style={{ justifyContent: 'flex-end', gap: 10, marginTop: 12 }}>
              <button className="btn" onClick={() => setSweepAll(false)} disabled={sweepBusy}>Close</button>
              <button className="btn btn-danger" disabled={sweepBusy || sweepText !== 'CONFIRM ALL' || eligible.length === 0}
                onClick={() => runSweepAll(eligible.map((p) => p.id))}>
                {sweepBusy ? 'Sending…' : `Send ${eligible.length} withdrawal${eligible.length === 1 ? '' : 's'}`}
              </button>
            </div>
          </Modal>
        );
      })()}

      {/* ===== Withdraw → confirm (estimate + typed CONFIRM) ===== */}
      {review && (
        <Modal onClose={() => !busy && setReview(null)} title="Confirm withdrawal">
          <div className="stack" style={{ gap: 10 }}>
            <div className="card" style={{ background: 'var(--bg-elev)', boxShadow: 'none', padding: 14 }}>
              <div className="flex between"><span className="muted">Currency / network</span><b>{c(review).label} · {c(review).net}</b></div>
              <div className="flex between" style={{ alignItems: 'flex-start' }}><span className="muted">To (saved address)</span>
                <code className="mono" style={{ wordBreak: 'break-all', textAlign: 'right', fontSize: '0.82rem', maxWidth: '70%' }}>
                  {maskAddr(addresses[review]?.address)}
                </code>
              </div>
              <div className="flex between"><span className="muted">Available balance</span>
                <b className="mono">{balances[review] != null ? `${coinOf(balances[review], c(review).decimals)} ${c(review).short}` : '—'}</b>
              </div>
            </div>

            <div className="flex" style={{ gap: 10 }}>
              <button className="btn btn-outline btn-sm" onClick={() => runEstimate(review)} disabled={estBusy}>
                {estBusy ? 'Checking…' : 'Estimate fee first'}
              </button>
              <span className="muted" style={{ fontSize: '0.8rem', alignSelf: 'center' }}>Nothing has been sent.</span>
            </div>

            {/* A failed estimate has no fee figures — showing "0" everywhere would read as a free transfer. */}
            {est && est.ok === false && (
              <p className="field-error"><Icon name="alert" size={15} /> Gateway estimate failed (HTTP {est.status || '?'}) — nothing was sent and no fee figures are available.</p>
            )}
            {est && est.ok !== false && (
              <div className="card" style={{ background: 'var(--bg-elev)', boxShadow: 'none', padding: 14 }}>
                <div className="flex between"><span className="muted">Send (from wallet)</span><b className="mono">{coinOf(balances[review], c(review).decimals)} {c(review).short}</b></div>
                <div className="flex between"><span className="muted">Network fee</span><span className="mono">{coinOf(est.fees?.network, c(review).decimals)} {c(review).short} <span className="faint">(est.)</span></span></div>
                {Number(est.fees?.processing) > 0 && (
                  <div className="flex between"><span className="muted">Processing fee</span><span className="mono">{coinOf(est.fees.processing, c(review).decimals)} {c(review).short}</span></div>
                )}
                <div className="flex between"><span className="muted">Arrives at address ≈</span><b className="mono">{coinOf(est.net_estimate, c(review).decimals)} {c(review).short}</b></div>
              </div>
            )}

            <p className="faint" style={{ fontSize: '0.83rem' }}>
              This sends real funds from the Apirone account. No separate password — your admin session
              authorizes this. The gateway transfer key never leaves the server; the result is audit-logged.
            </p>
            <label className="label">Type <b className="mono">CONFIRM</b> to enable the button</label>
            <input className="input mono" value={confirmText} onChange={(e) => setConfirmText(e.target.value)}
              placeholder="CONFIRM" autoCapitalize="characters" autoComplete="off" />
            <div className="flex" style={{ justifyContent: 'flex-end', gap: 10, marginTop: 6 }}>
              <button className="btn" onClick={() => setReview(null)} disabled={busy}>Cancel</button>
              <button className="btn btn-danger" disabled={busy || confirmText !== 'CONFIRM'} onClick={submit}>
                {busy ? 'Sending…' : 'Send withdrawal'}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* ===== Manage Saved Addresses ===== */}
      {addrModal && (
        <Modal onClose={() => setAddrModal(false)} title="Manage saved addresses">
          <p className="faint" style={{ fontSize: '0.85rem', marginBottom: 12 }}>
            One address per network — validated here and used automatically at withdraw time. Replacing an
            existing address requires explicit confirmation.
          </p>
          <p className="faint" style={{ fontSize: '0.8rem', marginBottom: 12 }}>
            USDT on BEP20 and ERC20 uses the same 0x address. Send USDT only on the network the panel
            shows; a deposit on any other network (including Polygon) cannot be withdrawn from here.
          </p>
          <div className="stack" style={{ gap: 10 }}>
            {Object.keys(CUR).map((id) => {
              const w = c(id);
              const saved = addresses[id];
              const changed = !!saved && !!drafts[id]?.trim() && !sameAddr(drafts[id], saved.address);
              return (
                <div key={id} className="card" style={{ background: 'var(--bg-elev)', boxShadow: 'none', padding: 12 }}>
                  <div className="flex between" style={{ marginBottom: 6 }}>
                    <b style={{ color: 'var(--text)' }}>{w.label}</b>
                    <span className="badge badge-muted" style={{ fontSize: '0.7rem' }}>{w.net}</span>
                  </div>
                  {saved && (
                    <div className="muted" style={{ fontSize: '0.78rem', wordBreak: 'break-all', marginBottom: 6 }}>Saved: {saved.address}</div>
                  )}
                  <input className="input mono" value={drafts[id] || ''} onChange={(e) => setDrafts({ ...drafts, [id]: e.target.value })}
                    placeholder={`Paste a ${w.net} address…`} autoComplete="off" />
                  {defaults[id] && !sameAddr(drafts[id], defaults[id]) && (
                    <button type="button" className="btn btn-outline btn-sm" style={{ marginTop: 6 }}
                      onClick={() => setDrafts({ ...drafts, [id]: defaults[id] })}>
                      Use my default address
                    </button>
                  )}
                  {changed && (
                    <label className="flex" style={{ gap: 8, marginTop: 8, cursor: 'pointer', alignItems: 'flex-start' }}>
                      <input type="checkbox" checked={replacing[id] === true} onChange={(e) => setReplacing({ ...replacing, [id]: e.target.checked })} style={{ marginTop: 3 }} />
                      <span className="muted" style={{ fontSize: '0.82rem' }}>
                        Replace the existing address (the old one will stop being used).
                      </span>
                    </label>
                  )}
                  <button className="btn btn-primary btn-sm" style={{ marginTop: 8 }} disabled={addrBusy || !drafts[id]?.trim()}
                    onClick={() => saveAddress(id)}>
                    <Icon name="check" size={14} stroke={2.4} /> Save address
                  </button>
                  {rowErr[id] && <div className="field-error" style={{ marginTop: 6, fontSize: '0.82rem' }}>{rowErr[id]}</div>}
                </div>
              );
            })}
            <div className="card" style={{ background: 'var(--bg-elev)', boxShadow: 'none', padding: 12, opacity: 0.75 }}>
              <div className="flex between">
                <b>USDT (Polygon)</b><span className="badge badge-muted" style={{ fontSize: '0.7rem' }}>Polygon</span>
              </div>
              <p className="faint" style={{ fontSize: '0.8rem', marginTop: 4 }}>
                Not supported — no Polygon network code in the official Apirone v2 API, so we do not save a
                fake address for it.
              </p>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
// Largest holdings first, as a share of the total. Prices come from the server; a coin
// with no price is listed separately, never shown as $0.
function UsdChart({ ids, usd }) {
  const rows = ids
    .map((id) => ({ id, short: CUR[id].short, label: CUR[id].label, cents: usd[id] }))
    .filter((r) => r.cents != null)
    .sort((a, b) => b.cents - a.cents);
  const total = rows.reduce((s, r) => s + r.cents, 0);
  const max = Math.max(1, ...rows.map((r) => r.cents));
  const pending = ids.filter((id) => usd[id] == null);
  const money = (cents) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return (
    <div className="card" style={{ marginBottom: 20 }}>
      <div className="flex between wrap" style={{ gap: 8, alignItems: 'baseline' }}>
        <div className="row-label">Holdings in USD</div>
        <b className="mono">Total {money(total)}</b>
      </div>
      {rows.length === 0 ? (
        <p className="faint" style={{ marginTop: 10 }}>No price data yet.</p>
      ) : rows.map((r) => (
        <div key={r.id} style={{ marginTop: 12 }}>
          <div className="flex between" style={{ fontSize: '0.9rem', gap: 8 }}>
            <span>{r.label}</span>
            <span className="mono">{money(r.cents)} · {total > 0 ? Math.round((r.cents * 100) / total) : 0}%</span>
          </div>
          <div style={{ height: 10, borderRadius: 999, background: 'var(--bg-elev)', overflow: 'hidden', marginTop: 4 }}>
            <div style={{ width: `${(r.cents * 100) / max}%`, height: '100%', background: 'linear-gradient(90deg, var(--accent), var(--accent-2))' }} />
          </div>
        </div>
      ))}
      {pending.length > 0 && (
        <p className="faint" style={{ fontSize: '0.8rem', marginTop: 10 }}>
          Price unavailable for {pending.map((id) => CUR[id].short).join(', ')}.
        </p>
      )}
    </div>
  );
}
