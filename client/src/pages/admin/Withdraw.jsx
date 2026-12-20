import { useEffect, useMemo, useRef, useState } from 'react';
import { get, post, put } from '../../api.js';
import { useToast, timeAgo, fmtUsd, Icon, Modal } from '../../ui.jsx';

// Admin/Owner-only crypto withdrawal (Apirone).
//  * The admin can send an exact amount to a typed address, or sweep a whole
//    balance to the saved address.
//  * Every address is validated on the server for its own network.
//  * Nothing is sent without an estimate + explicit typed CONFIRM.
//  * A withdrawal is only marked Completed when the gateway says the on-chain
//    transaction is confirmed. An HTTP 200 from the transfer call is not proof.
const FALLBACK_CUR = [
  { id: 'BTC', label: 'Bitcoin', ticker: 'BTC', net: 'Bitcoin', decimals: 8, amount_mode: true },
  { id: 'LTC', label: 'Litecoin', ticker: 'LTC', net: 'Litecoin', decimals: 8, amount_mode: true },
  { id: 'TRC20_USDT', label: 'USDT (TRC20)', ticker: 'USDT', net: 'TRC20', decimals: 6, amount_mode: true },
  { id: 'BEP20_USDT', label: 'USDT (BEP20)', ticker: 'USDT', net: 'BEP20', decimals: 18, amount_mode: false },
];

const coinOf = (minor, dec) => (Number(minor || 0) / Math.pow(10, dec)).toLocaleString('en-US', { maximumFractionDigits: dec });
const sameAddr = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
const maskAddr = (a) => { a = String(a || ''); return a.length <= 12 ? a : `${a.slice(0, 6)}…${a.slice(-4)}`; };

const STATUS = {
  pending: ['Pending — waiting for the gateway', 'badge-warn'],
  sent: ['Sent to gateway — not confirmed yet', 'badge-warn'],
  processing: ['Processing — on-chain, not confirmed', 'badge-warn'],
  completed: ['Completed — confirmed by the gateway', 'badge-success'],
  failed: ['Failed — nothing sent', 'badge-danger'],
  unknown: ['Unknown — do not retry, verify on the gateway', 'badge-danger'],
};

export default function AdminWithdraw() {
  const toast = useToast();
  const [configured, setConfigured] = useState(false);
  const [currencies, setCurrencies] = useState(FALLBACK_CUR);
  const [unsupported, setUnsupported] = useState([]);
  const [balances, setBalances] = useState({});
  const [usd, setUsd] = useState({});
  const [balFail, setBalFail] = useState([]);
  const [addresses, setAddresses] = useState({});
  const [history, setHistory] = useState([]);
  const [defaults, setDefaults] = useState({});
  const [updatedAt, setUpdatedAt] = useState(null);
  const [loadErr, setLoadErr] = useState('');
  const [balErr, setBalErr] = useState('');

  // History filters.
  const [fStatus, setFStatus] = useState('');
  const [fCurrency, setFCurrency] = useState('');
  const [fFrom, setFFrom] = useState('');
  const [fTo, setFTo] = useState('');

  // Withdraw modal.
  const [review, setReview] = useState(null);        // { currency, address, amount, fee }
  const [est, setEst] = useState(null);
  const [estBusy, setEstBusy] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const [idemKey, setIdemKey] = useState('');
  const [formErr, setFormErr] = useState('');
  const [lastResult, setLastResult] = useState(null);

  // Sweep-all modal.
  const [sweepAll, setSweepAll] = useState(false);
  const [sweepText, setSweepText] = useState('');
  const [sweepBusy, setSweepBusy] = useState(false);
  const [sweepLog, setSweepLog] = useState(null);

  // Manage saved addresses modal.
  const [addrModal, setAddrModal] = useState(false);
  const [drafts, setDrafts] = useState({});
  const [replacing, setReplacing] = useState({});
  const [addrBusy, setAddrBusy] = useState(false);
  const [rowErr, setRowErr] = useState({});

  const c = (id) => currencies.find((x) => x.id === id) || FALLBACK_CUR.find((x) => x.id === id)
    || { id, label: id, ticker: id, net: id, decimals: 8, amount_mode: true };

  const applyAddresses = (list, defs) => {
    const savedMap = Object.fromEntries((list || []).map((a) => [a.currency, a.address]));
    setAddresses(Object.fromEntries((list || []).map((a) => [a.currency, a])));
    setDrafts(Object.fromEntries(currencies.map((x) => [x.id, savedMap[x.id] || (defs || {})[x.id] || ''])));
  };

  const historyQuery = () => {
    const q = new URLSearchParams();
    if (fStatus) q.set('status', fStatus);
    if (fCurrency) q.set('currency', fCurrency);
    if (fFrom) q.set('from', String(new Date(fFrom).getTime()));
    if (fTo) q.set('to', String(new Date(fTo).getTime()));
    return q.toString();
  };

  const load = async () => {
    setLoadErr('');
    let defs = {};
    try {
      const d = await get('/api/admin/withdrawals');
      setConfigured(d.configured);
      setHistory(d.withdrawals || []);
      setCurrencies(d.currencies?.length ? d.currencies : FALLBACK_CUR);
      setUnsupported(d.unsupported || []);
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

  const reloadHistory = async () => {
    try {
      const d = await get(`/api/admin/withdrawals?${historyQuery()}`);
      setHistory(d.withdrawals || []);
    } catch (x) { toast(x.message, 'error'); }
  };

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
      setBalErr('Could not refresh balances — showing the last known values.');
    } finally { balInFlight.current = false; }
  };

  useEffect(() => {
    if (!configured) return undefined;
    const t = setInterval(reloadBalances, 30000);
    return () => clearInterval(t);
  }, [configured]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load(); reloadBalances(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (review) setIdemKey(crypto.randomUUID()); }, [review]);

  const openWithdraw = (id) => {
    if (!configured) { toast('Configure Apirone credentials in Settings first.', 'error'); return; }
    const bal = balances[id];
    if (bal != null && !(bal > 0)) { toast(`The ${c(id).ticker} balance is 0, so there is nothing to withdraw.`, 'warn'); return; }
    setReview({ currency: id, address: addresses[id]?.address || defaults[id] || '', amount: '', fee: 'normal' });
    setEst(null); setConfirmText(''); setFormErr(''); setLastResult(null);
  };

  const runEstimate = async () => {
    if (!review) return;
    setFormErr(''); setEstBusy(true);
    try {
      const d = await post('/api/admin/withdrawals/estimate', {
        currency: review.currency,
        address: review.address,
        amount_coin: review.amount,
        mode: 'amount',
        fee: review.fee,
        subtract_fee: true,
      });
      setEst(d);
      if (d.ok === false) setFormErr(d.provider_message || 'The gateway refused the estimate. Nothing was sent.');
    } catch (x) {
      setEst(null); setFormErr(x.message);
    } finally { setEstBusy(false); }
  };

  const submit = async () => {
    if (!review) return;
    if (confirmText !== 'CONFIRM') { toast('Type CONFIRM before anything is sent.', 'error'); return; }
    setBusy(true); setFormErr('');
    try {
      const d = await post('/api/admin/withdrawals', {
        currency: review.currency,
        address: review.address,
        amount_coin: review.amount,
        mode: 'amount',
        fee: review.fee,
        subtract_fee: true,
        confirmed: true,
        idempotency_key: idemKey,
      });
      const w = d?.withdrawal || {};
      setLastResult(w);
      toast(`Sent to gateway — id ${w.transfer_ref || '…'}${w.tx_hash ? ` · tx ${w.tx_hash.slice(0, 12)}…` : ''}`, 'success');
      setConfirmText('');
      load(); reloadBalances();
    } catch (x) {
      if (x.code === 'DUPLICATE') setFormErr(x.message || 'Already submitted — nothing duplicated.');
      else setFormErr(x.message);
    } finally { setBusy(false); }
  };

  const checkStatus = async (id) => {
    try {
      const d = await post(`/api/admin/withdrawals/${id}/check`, {});
      toast(d.unchanged ? `Status unchanged: ${d.status}.` : `Gateway says: ${d.status}.`, d.status === 'completed' ? 'success' : 'warn');
      reloadHistory();
    } catch (x) { toast(x.message, 'error'); }
  };

  // A row with no gateway reference cannot be checked. The admin closes it by
  // hand after looking at the gateway dashboard.
  const resolveRow = async (w) => {
    const answer = String(window.prompt(
      `Withdrawal #${w.id} has no gateway reference and is stuck as "${w.status}".\n` +
      'Look at the gateway dashboard first.\n\n' +
      'Type NOT SENT if the gateway shows no transfer, or SENT if the funds left.',
      ''
    ) || '').trim().toUpperCase();
    const outcome = answer === 'NOT SENT' ? 'not_sent' : answer === 'SENT' ? 'sent' : null;
    if (!outcome) return toast('Type NOT SENT or SENT.', 'error');
    try {
      await post(`/api/admin/withdrawals/${w.id}/resolve`, { outcome, confirmed: true });
      toast(outcome === 'not_sent' ? 'Closed as failed. Nothing was sent.' : 'Recorded as sent (not confirmed by the gateway).', outcome === 'not_sent' ? 'success' : 'warn');
      reloadHistory();
    } catch (x) { toast(x.message, 'error'); }
  };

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
    setSweepBusy(false); setSweepText('');
    const sent = log.filter((l) => l.ok).length;
    toast(`${sent} of ${ids.length} withdrawal${ids.length === 1 ? '' : 's'} sent. Check the log below.`, sent === ids.length ? 'success' : 'warn');
    load(); reloadBalances(); reloadHistory();
  };

  const saveAddress = async (currency) => {
    const meta = c(currency);
    const address = String(drafts[currency] || '').trim();
    if (!address) { setRowErr({ ...rowErr, [currency]: 'Enter an address.' }); return; }
    setAddrBusy(true); setRowErr({ ...rowErr, [currency]: '' });
    try {
      await put(`/api/admin/withdrawals/addresses/${currency}`, { address, confirm_replace: replacing[currency] === true });
      toast(`${meta.label} address saved.`, 'success');
      const d = await get('/api/admin/withdrawals/addresses');
      applyAddresses(d.addresses, d.defaults || defaults);
    } catch (x) {
      const msg = x.code === 'ADDRESS_REPLACE_CONFIRM'
        ? 'That network already has an address — tick “replace” to swap it.'
        : `Not saved: ${x.message || 'unknown error'}`;
      setRowErr((e) => ({ ...e, [currency]: msg }));
    } finally { setAddrBusy(false); }
  };

  const whyNot = (id) => {
    if (!configured) return 'Apirone is not configured. Add the account ID and transfer key in Settings.';
    const bal = balances[id];
    if (bal == null) return balFail.includes(id) ? `The ${c(id).ticker} balance could not be read from Apirone. Press Refresh balances.` : 'Balance not loaded yet. Press Refresh balances.';
    if (!(bal > 0)) return `The ${c(id).ticker} balance is 0, so there is nothing to withdraw.`;
    return null;
  };

  const eligibleSweep = useMemo(() => currencies.map((x) => {
    const bal = balances[x.id];
    const reason = !addresses[x.id] ? 'No saved address' : bal == null ? 'Balance unavailable' : bal <= 0 ? 'Empty' : null;
    return { ...x, bal, reason };
  }).filter((p) => !p.reason), [currencies, balances, addresses]);

  const reviewC = review ? c(review.currency) : null;
  const fees = est && est.ok !== false ? est.fees : null;
  const net = est && est.ok !== false ? est.net_estimate : null;
  const amountMinor = review && est?.estimate?.amount ? Number(est.estimate.amount) : null;

  return (
    <>
      <h1 className="page-title">Wallet / Withdraw</h1>
      <p className="page-sub">
        Send an exact amount to your own wallet address, or sweep a full balance. Addresses are checked per
        network on the server. Nothing is sent without an estimate and a typed CONFIRM.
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
            <Icon name="send" size={14} stroke={2} /> Withdraw all
          </button>
        )}
        {configured && (
          <span className="faint" style={{ fontSize: '0.8rem', alignSelf: 'center' }}>
            Live · every 30s{updatedAt ? ` · updated ${updatedAt.toLocaleTimeString('en-IN')}` : ''}
          </span>
        )}
        {balErr && <span className="badge badge-warn" style={{ alignSelf: 'center', fontSize: '0.72rem' }}>{balErr}</span>}
        {loadErr && <div className="field-error" style={{ width: '100%' }}>{loadErr}</div>}
        {!configured && <span className="badge badge-warn">Apirone not configured — withdrawals disabled (no fakes)</span>}
      </div>

      {/* Wallet */}
      <div className="card" style={{ marginBottom: 20, padding: 0, overflow: 'hidden' }}>
        <div className="row-label" style={{ padding: '14px 18px', borderBottom: '1px solid var(--border-soft)' }}>
          <Icon name="wallet" size={16} style={{ verticalAlign: '-3px', marginRight: 6 }} /> Wallet
        </div>
        <div className="table-wrap" style={{ border: 'none' }}>
          <table>
            <thead><tr><th>Currency / network</th><th>Balance</th><th>Saved address</th><th /></tr></thead>
            <tbody>
              {currencies.map((w) => {
                const bal = balances[w.id];
                const saved = addresses[w.id];
                const unreachable = !configured || bal == null;
                return (
                  <tr key={w.id}>
                    <td><b>{w.label}</b><div className="faint" style={{ fontSize: '0.78rem' }}>{w.net}</div></td>
                    <td className="mono">
                      {unreachable ? <span className="faint">—</span> : `${coinOf(bal, w.decimals)} ${w.ticker}`}
                      {balFail.includes(w.id) && <span className="faint" style={{ fontSize: '0.75rem', marginLeft: 6 }}>(unavailable)</span>}
                    </td>
                    <td>
                      {saved ? (
                        <code className="mono" style={{ fontSize: '0.78rem', wordBreak: 'break-all' }} title={saved.address}>{maskAddr(saved.address)}</code>
                      ) : <span className="faint" style={{ fontSize: '0.8rem' }}>No address saved</span>}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button className="btn btn-primary btn-sm" style={whyNot(w.id) ? { opacity: 0.55 } : undefined}
                        onClick={() => { const why = whyNot(w.id); if (why) { toast(why, 'warn'); return; } openWithdraw(w.id); }}>
                        <Icon name="send" size={14} stroke={2.2} /> Withdraw
                      </button>
                      {whyNot(w.id) && <div className="faint" style={{ fontSize: '0.72rem', marginTop: 4, maxWidth: 220, marginLeft: 'auto' }}>{whyNot(w.id).split('. ')[0].replace(/\.$/, '')}</div>}
                    </td>
                  </tr>
                );
              })}
              {unsupported.map((u) => (
                <tr key={u.id}>
                  <td><span style={{ opacity: 0.6 }}>{u.id}</span><div className="faint" style={{ fontSize: '0.78rem' }}>Polygon</div></td>
                  <td colSpan={2}><span className="faint" style={{ fontSize: '0.8rem' }}>Not available — {u.reason}.</span></td>
                  <td style={{ textAlign: 'right' }}><button className="btn btn-sm" disabled title={u.reason}>Withdraw</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* History */}
      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        <div className="row-label" style={{ padding: '14px 18px', borderBottom: '1px solid var(--border-soft)', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <span><Icon name="clock" size={16} style={{ verticalAlign: '-3px', marginRight: 6 }} /> Withdrawal history</span>
          <span className="faint" style={{ fontSize: '0.75rem' }}>{history.length} shown</span>
        </div>
        <div className="flex wrap" style={{ gap: 8, padding: '12px 18px' }}>
          <select className="input" style={{ maxWidth: 170 }} value={fStatus} onChange={(e) => setFStatus(e.target.value)}>
            <option value="">All statuses</option>
            {Object.keys(STATUS).map((s) => <option key={s} value={s}>{STATUS[s][0].split(' —')[0]}</option>)}
          </select>
          <select className="input" style={{ maxWidth: 170 }} value={fCurrency} onChange={(e) => setFCurrency(e.target.value)}>
            <option value="">All currencies</option>
            {currencies.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
          </select>
          <input className="input" type="date" style={{ maxWidth: 165 }} value={fFrom} onChange={(e) => setFFrom(e.target.value)} />
          <input className="input" type="date" style={{ maxWidth: 165 }} value={fTo} onChange={(e) => setFTo(e.target.value)} />
          <button className="btn btn-outline btn-sm" onClick={reloadHistory}><Icon name="search" size={14} stroke={2} /> Filter</button>
          <button className="btn btn-sm" onClick={() => { setFStatus(''); setFCurrency(''); setFFrom(''); setFTo(''); setTimeout(reloadHistory, 0); }}>Clear</button>
        </div>
        {history.length === 0 ? (
          <div className="empty" style={{ padding: 28 }}>
            <div className="empty-icon"><Icon name="send" size={30} stroke={1.4} /></div>
            <div className="empty-text">No withdrawals yet</div>
            <div className="empty-sub">Every transfer — sent, failed or unconfirmed — is recorded here for audit.</div>
          </div>
        ) : (
          <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table>
              <thead>
                <tr><th>#</th><th>Currency</th><th>Amount</th><th>Destination</th><th>Status</th><th>Ref / Tx</th><th>Created</th><th>Done</th><th /></tr>
              </thead>
              <tbody>
                {history.map((w) => {
                  const wc = c(w.currency);
                  const [stLabel, stCls] = STATUS[w.status] || [w.status, 'badge-muted'];
                  const canCheck = w.transfer_ref && !['completed', 'failed'].includes(w.status);
                  const canResolve = !w.transfer_ref && ['pending', 'unknown'].includes(w.status);
                  return (
                    <tr key={w.id}>
                      <td className="mono faint">{w.id}</td>
                      <td><b>{wc.ticker}</b><div className="faint" style={{ fontSize: '0.75rem' }}>{w.network || wc.net}</div></td>
                      <td>
                        <span className="mono">{w.mode === 'sweep' ? `ALL (${coinOf(w.amount_minor, wc.decimals)} ${wc.ticker})` : `${coinOf(w.amount_minor, wc.decimals)} ${wc.ticker}`}</span>
                        {w.amount_usd ? <div className="faint" style={{ fontSize: '0.75rem' }}>≈ {fmtUsd(w.amount_usd / 100)}</div> : null}
                      </td>
                      <td><code className="mono faint" style={{ fontSize: '0.78rem' }}>{w.address_masked || maskAddr(w.address)}</code></td>
                      <td><span className={`badge ${stCls}`}>{stLabel}</span>{w.error && <div className="faint" style={{ fontSize: '0.72rem', maxWidth: 220 }}>{w.error}</div>}</td>
                      <td className="mono faint" style={{ fontSize: '0.75rem', maxWidth: 170, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                        title={`ref ${w.transfer_ref || '—'}${w.tx_hash ? `\ntx ${w.tx_hash}` : ''}`}>
                        {w.tx_hash ? <>tx {String(w.tx_hash).slice(0, 14)}…</> : (w.transfer_ref ? `ref ${String(w.transfer_ref).slice(0, 12)}…` : '—')}
                      </td>
                      <td className="faint">{timeAgo(w.created_at)}</td>
                      <td className="faint">{w.confirmed_at ? timeAgo(w.confirmed_at) : (w.executed_at ? timeAgo(w.executed_at) : '—')}</td>
                      <td style={{ textAlign: 'right' }}>
                        {canCheck && <button className="btn btn-outline btn-sm" onClick={() => checkStatus(w.id)}>Check status</button>}
                        {canResolve && <button className="btn btn-outline btn-sm" onClick={() => resolveRow(w)}>Resolve</button>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Withdraw exact amount */}
      {review && (
        <Modal onClose={() => !busy && setReview(null)} title={`Withdraw ${reviewC.label}`}>
          <div className="stack" style={{ gap: 10 }}>
            <div className="flex between"><span className="muted">Network</span><b>{reviewC.net}</b></div>
            <div className="flex between"><span className="muted">Available balance</span>
              <b className="mono">{balances[review.currency] != null ? `${coinOf(balances[review.currency], reviewC.decimals)} ${reviewC.ticker}` : '—'}</b>
            </div>

            <label className="label" htmlFor="wd-address">Destination address</label>
            <input id="wd-address" className="input mono" value={review.address} autoComplete="off"
              onChange={(e) => { setReview({ ...review, address: e.target.value }); setEst(null); setFormErr(''); }}
              placeholder={`Paste your ${reviewC.net} address`} disabled={busy} />
            {addresses[review.currency] && !sameAddr(review.address, addresses[review.currency].address) && (
              <button type="button" className="btn btn-outline btn-sm"
                onClick={() => { setReview({ ...review, address: addresses[review.currency].address }); setEst(null); }}>
                Use saved address ({maskAddr(addresses[review.currency].address)})
              </button>
            )}

            {reviewC.amount_mode ? (
              <>
                <label className="label" htmlFor="wd-amount">Amount in {reviewC.ticker}</label>
                <input id="wd-amount" className="input mono" inputMode="decimal" value={review.amount} autoComplete="off"
                  onChange={(e) => { setReview({ ...review, amount: e.target.value }); setEst(null); setFormErr(''); }}
                  placeholder="0.0" disabled={busy} />
                {balances[review.currency] != null && (
                  <button type="button" className="btn btn-outline btn-sm"
                    onClick={() => { setReview({ ...review, amount: String(Number(balances[review.currency]) / Math.pow(10, reviewC.decimals)) }); setEst(null); }}>
                    Use full balance
                  </button>
                )}
              </>
            ) : (
              <p className="faint" style={{ fontSize: '0.82rem' }}>
                This network has 18-decimal amounts, which cannot be sent exactly as a fixed number. Use
                “Withdraw all” for {reviewC.ticker}.
              </p>
            )}

            <div className="flex" style={{ gap: 10 }}>
              <button className="btn btn-outline btn-sm" onClick={runEstimate} disabled={estBusy || busy || !review.amount}>
                {estBusy ? 'Checking…' : 'Estimate fees'}
              </button>
              <span className="muted" style={{ fontSize: '0.8rem', alignSelf: 'center' }}>Nothing has been sent.</span>
            </div>

            {formErr && <p className="field-error" role="alert"><Icon name="alert" size={15} /> {formErr}</p>}

            {fees && (
              <div className="card" style={{ background: 'var(--bg-elev)', boxShadow: 'none', padding: 14 }}>
                <div className="flex between"><span className="muted">Send amount</span><b className="mono">{amountMinor != null ? `${coinOf(amountMinor, reviewC.decimals)} ${reviewC.ticker}` : '—'}</b></div>
                <div className="flex between"><span className="muted">Network fee (est.)</span><span className="mono">{coinOf(fees.network, reviewC.decimals)} {reviewC.ticker}</span></div>
                {Number(fees.processing) > 0 && (
                  <div className="flex between"><span className="muted">Processing fee</span><span className="mono">{coinOf(fees.processing, reviewC.decimals)} {reviewC.ticker}</span></div>
                )}
                <div className="flex between"><span className="muted">Recipient gets ≈</span><b className="mono">{net != null ? `${coinOf(net, reviewC.decimals)} ${reviewC.ticker}` : '—'}</b></div>
              </div>
            )}

            {lastResult ? (
              <div className="card" style={{ background: 'var(--bg-elev)', boxShadow: 'none', padding: 14 }}>
                <b style={{ color: 'var(--success)' }}>Accepted by the gateway</b>
                <div className="flex between" style={{ marginTop: 6 }}><span className="muted">Reference</span><code className="mono">{lastResult.transfer_ref}</code></div>
                <div className="flex between"><span className="muted">Tx hash</span><code className="mono">{lastResult.tx_hash || 'not reported yet'}</code></div>
                <p className="faint" style={{ fontSize: '0.8rem', marginTop: 6 }}>Status stays “Sent to gateway” until the provider confirms the transaction. Use Check status.</p>
                <button className="btn btn-outline btn-sm" style={{ marginTop: 8 }} onClick={() => setReview(null)}>Close</button>
              </div>
            ) : (
              <>
                <label className="label">Type <b className="mono">CONFIRM</b> to send real funds</label>
                <input className="input mono" value={confirmText} onChange={(e) => setConfirmText(e.target.value)}
                  placeholder="CONFIRM" autoCapitalize="characters" autoComplete="off" disabled={busy} />
                <div className="card" style={{ background: 'var(--bg-elev)', boxShadow: 'none', padding: 12 }}>
                  <div className="faint" style={{ fontSize: '0.78rem' }}>Review</div>
                  <div className="flex between"><span className="muted">To</span><code className="mono" style={{ wordBreak: 'break-all', fontSize: '0.78rem', maxWidth: '70%', textAlign: 'right' }}>{review.address || '—'}</code></div>
                  <div className="flex between"><span className="muted">Amount</span><b className="mono">{review.amount || '—'} {reviewC.ticker}</b></div>
                  <div className="flex between"><span className="muted">Network</span><b>{reviewC.net}</b></div>
                </div>
                <div className="flex" style={{ justifyContent: 'flex-end', gap: 10 }}>
                  <button className="btn" onClick={() => setReview(null)} disabled={busy}>Cancel</button>
                  <button className="btn btn-danger" disabled={busy || confirmText !== 'CONFIRM' || !est || est.ok === false || !est.ok} onClick={submit}>
                    {busy ? 'Sending…' : 'Send withdrawal'}
                  </button>
                </div>
              </>
            )}
          </div>
        </Modal>
      )}

      {/* Sweep all */}
      {sweepAll && (
        <Modal onClose={() => !sweepBusy && setSweepAll(false)} title="Withdraw all to saved addresses">
          <p className="muted" style={{ fontSize: '0.9rem', marginTop: 0 }}>
            Each currency with a saved address and a balance is swept to that address. Network fees are taken
            from each amount. Nothing is sent until you type CONFIRM ALL.
          </p>
          <div className="stack" style={{ gap: 8 }}>
            {currencies.map((x) => {
              const bal = balances[x.id];
              const reason = !addresses[x.id] ? 'No saved address' : bal == null ? 'Balance unavailable' : bal <= 0 ? 'Empty' : null;
              return (
                <div key={x.id} className="flex between wrap" style={{ gap: 8, fontSize: '0.88rem', padding: '8px 10px', border: '1px solid var(--border-soft)', borderRadius: 10 }}>
                  <span><b>{x.ticker}</b> <span className="faint">{x.label}</span></span>
                  <span className="mono">{reason ? <span className="faint">{reason}</span> : `${coinOf(bal, x.decimals)} → ${maskAddr(addresses[x.id].address)}`}</span>
                </div>
              );
            })}
          </div>
          {sweepLog && (
            <div className="stack" style={{ gap: 6, marginTop: 12 }}>
              {sweepLog.map((l) => (
                <div key={l.id} className="faint" style={{ fontSize: '0.85rem' }}>
                  <b>{c(l.id).ticker}</b>: {l.ok ? `sent (gateway id ${l.ref || '…'})` : `not sent: ${l.message}`}
                </div>
              ))}
            </div>
          )}
          <label className="label" style={{ marginTop: 14 }}>Type <b className="mono">CONFIRM ALL</b> to enable the button</label>
          <input className="input mono" value={sweepText} onChange={(e) => setSweepText(e.target.value)}
            placeholder="CONFIRM ALL" autoCapitalize="characters" autoComplete="off" disabled={sweepBusy} />
          <div className="flex" style={{ justifyContent: 'flex-end', gap: 10, marginTop: 12 }}>
            <button className="btn" onClick={() => setSweepAll(false)} disabled={sweepBusy}>Close</button>
            <button className="btn btn-danger" disabled={sweepBusy || sweepText !== 'CONFIRM ALL' || eligibleSweep.length === 0}
              onClick={() => runSweepAll(eligibleSweep.map((p) => p.id))}>
              {sweepBusy ? 'Sending…' : `Send ${eligibleSweep.length} withdrawal${eligibleSweep.length === 1 ? '' : 's'}`}
            </button>
          </div>
        </Modal>
      )}

      {/* Saved addresses */}
      {addrModal && (
        <Modal onClose={() => setAddrModal(false)} title="Manage saved addresses">
          <p className="faint" style={{ fontSize: '0.85rem', marginBottom: 12 }}>
            One address per network — validated here and offered as a prefill at withdraw time. You can also type
            a destination directly in the withdrawal form.
          </p>
          <div className="stack" style={{ gap: 10 }}>
            {currencies.map((w) => {
              const saved = addresses[w.id];
              const changed = !!saved && !!drafts[w.id]?.trim() && !sameAddr(drafts[w.id], saved.address);
              return (
                <div key={w.id} className="card" style={{ background: 'var(--bg-elev)', boxShadow: 'none', padding: 12 }}>
                  <div className="flex between" style={{ marginBottom: 6 }}>
                    <b style={{ color: 'var(--text)' }}>{w.label}</b>
                    <span className="badge badge-muted" style={{ fontSize: '0.7rem' }}>{w.net}</span>
                  </div>
                  {saved && <div className="muted" style={{ fontSize: '0.78rem', wordBreak: 'break-all', marginBottom: 6 }}>Saved: {saved.address}</div>}
                  <input className="input mono" value={drafts[w.id] || ''} onChange={(e) => setDrafts({ ...drafts, [w.id]: e.target.value })}
                    placeholder={`Paste a ${w.net} address…`} autoComplete="off" />
                  {defaults[w.id] && !sameAddr(drafts[w.id], defaults[w.id]) && (
                    <button type="button" className="btn btn-outline btn-sm" style={{ marginTop: 6 }} onClick={() => setDrafts({ ...drafts, [w.id]: defaults[w.id] })}>
                      Use my default address
                    </button>
                  )}
                  {changed && (
                    <label className="flex" style={{ gap: 8, marginTop: 8, cursor: 'pointer', alignItems: 'flex-start' }}>
                      <input type="checkbox" checked={replacing[w.id] === true} onChange={(e) => setReplacing({ ...replacing, [w.id]: e.target.checked })} style={{ marginTop: 3 }} />
                      <span className="muted" style={{ fontSize: '0.82rem' }}>Replace the existing address.</span>
                    </label>
                  )}
                  <button className="btn btn-primary btn-sm" style={{ marginTop: 8 }} disabled={addrBusy || !drafts[w.id]?.trim()} onClick={() => saveAddress(w.id)}>
                    <Icon name="check" size={14} stroke={2.4} /> Save address
                  </button>
                  {rowErr[w.id] && <div className="field-error" style={{ marginTop: 6, fontSize: '0.82rem' }}>{rowErr[w.id]}</div>}
                </div>
              );
            })}
          </div>
        </Modal>
      )}
    </>
  );
}
