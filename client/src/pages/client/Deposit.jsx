import { useState, useEffect, useRef } from 'react';
import { playChime, primeSound } from '../../lib/sound.js';
import { Link } from 'react-router-dom';
import { get, post } from '../../api.js';
import { useToast, fmtInr, fmtUsd, fmtRateINR, timeAgo, Icon } from '../../ui.jsx';
import QRCode from 'qrcode';
import { useDepositMaintenance, isDepositMaintenanceError } from '../../lib/depositMaintenance.js';
import DepositMaintenanceBanner from '../../lib/DepositMaintenanceBanner.jsx';

const CUR = {
  LTC: { label: 'Litecoin', short: 'LTC', chain: 'Litecoin network', fmt: 'LTC', decimals: 8, code: 'ltc' },
  BEP20_USDT: { label: 'USDT (BEP20)', short: 'USDT', chain: 'BNB Smart Chain (BEP20)', fmt: 'USDT', decimals: 18, code: 'usdt@bnb' },
  ERC20_USDT: { label: 'USDT (ERC20)', short: 'USDT', chain: 'Ethereum (ERC20)', fmt: 'USDT', decimals: 6, code: 'usdt@eth' },
  TRC20_USDT: { label: 'USDT (TRC20)', short: 'USDT', chain: 'TRON (TRC20)', fmt: 'USDT', decimals: 6, code: 'usdt@trx' },
  BTC: { label: 'Bitcoin', short: 'BTC', chain: 'Bitcoin network', fmt: 'BTC', decimals: 8, code: 'btc' },
  BCH: { label: 'Bitcoin Cash', short: 'BCH', chain: 'Bitcoin Cash network', fmt: 'BCH', decimals: 8, code: 'bch' },
  DOGE: { label: 'Dogecoin', short: 'DOGE', chain: 'Dogecoin network', fmt: 'DOGE', decimals: 8, code: 'doge' },
  TRX: { label: 'TRON', short: 'TRX', chain: 'TRON network', fmt: 'TRX', decimals: 6, code: 'trx' },
  GRAM: { label: 'GRAM', short: 'GRAM', chain: 'GRAM network', fmt: 'GRAM', decimals: 9, code: 'gram' },
  TRC20_USDC: { label: 'USDC (TRC20)', short: 'USDC', chain: 'TRON (TRC20)', fmt: 'USDC', decimals: 6, code: 'usdc@trx' },
  ERC20_USDC: { label: 'USDC (ERC20)', short: 'USDC', chain: 'Ethereum (ERC20)', fmt: 'USDC', decimals: 6, code: 'usdc@eth' },
  TON_USDT: { label: 'USDT (TON)', short: 'USDT', chain: 'TON network', fmt: 'USDT', decimals: 6, code: 'usdt@ton' },
};

// Real crypto display: amount_minor is an integer of the currency's own
// decimals (e.g. 5_000_000 LTC satoshi = "0.05 LTC"). Never rendered as USD.
// Returns '' for a missing amount so callers can fall back to the USD figure —
// "0" is truthy and would silently defeat that fallback.
const fmtCrypto = (currency, minor) => {
  if (minor == null) return '';
  const dec = CUR[currency]?.decimals ?? 8;
  const n = (Number(minor) || 0) / Math.pow(10, dec);
  return n.toLocaleString('en-US', { maximumFractionDigits: dec });
};

function clockTil(ms) {
  if (!ms || ms < Date.now()) return 'expired';
  const s = Math.floor((ms - Date.now()) / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return `${h}h ${String(m).padStart(2, '0')}m left`;
}

export default function Deposit() {
  const toast = useToast();
  const [cryptos, setCryptos] = useState([]);
  const [sim, setSim] = useState(false);
  const [rate, setRate] = useState(100);
  const [currency, setCurrency] = useState('LTC');
  const [poly, setPoly] = useState(false); // USDT on Polygon (proof-based) instead of an Apirone coin
  const [showOther, setShowOther] = useState(false); // reveals the full coin list
  const invoiceRef = useRef(null);                   // scrolled to once an invoice is created
  const [amountUsd, setAmountUsd] = useState('');
  const [invoice, setInvoice] = useState(null);   // reopens the SAME invoice
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [hist, setHist] = useState([]);
  const [now, setNow] = useState(Date.now());
  const [copyState, setCopyState] = useState(null); // 'ok' | 'err' | null
  const [qrDataUrl, setQrDataUrl] = useState('');
  // Maintenance switch for crypto. Blocks only creating a new invoice; open
  // invoices, their QR and history stay available.
  const maint = useDepositMaintenance();
  const cryptoOff = maint.crypto.maintenance;

  const refresh = async () => {
    const [c, h] = await Promise.all([get('/api/cryptos'), get('/api/deposits')]);
    setCryptos(c.cryptos); setSim(c.simulated);
    setRate(h.exchange_rate);
    setHist(h.deposits);
  };

  // Auto-reopen the most recent still-pending invoice after a page load, so the
  // address doesn't get lost. Confirmed rows are re-openable from history.
  const load = async () => {
    const h = await get('/api/deposits');
    setRate(h.exchange_rate);
    setHist(h.deposits);
    if (!invoice) {
      const pending = h.deposits.find((d) => d.status === 'pending');
      if (pending) openInvoice(pending.id);
    }
  };
  useEffect(() => { refresh(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  // Clicking a history row reopens the SAME deposit invoice from the server
  // (address/QR/network/amount/status/expiry) — never creates a new one (Task 2).
  const openInvoice = async (id) => {
    try {
      const d = await get(`/api/deposits/${id}`);
      setInvoice(d.deposit);
      setErr('');
    } catch (x) {
      setErr(x.message);
    }
  };

  // Live countdown + auto-refresh while an invoice is awaiting payment.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    if (invoice && ['pending', 'in_progress'].includes(invoice.status)) {
      const id = setInterval(refresh, 8000);
      return () => clearInterval(id);
    }
  }, [invoice?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  // QR payload — the REAL crypto amount derived from amount_minor, never the
  // USD figure. Standard: litecoin: for LTC; plain address for EVM tokens.
  useEffect(() => {
    if (invoice?.address && ['pending', 'in_progress'].includes(invoice.status)) {
      const coin = fmtCrypto(invoice.currency, invoice.amount_minor);
      const payload = invoice.currency === 'LTC'
        ? `litecoin:${invoice.address}?amount=${coin}`
        : invoice.address;
      // Standard dark-on-white code: scanners read it in both themes (an inverted
      // dark-background code is refused by some wallet apps).
      QRCode.toDataURL(payload, { width: 180, margin: 1, color: { dark: '#0f172a', light: '#ffffff' } })
        .then(setQrDataUrl)
        .catch(() => setQrDataUrl(''));
    }
  }, [invoice?.address, invoice?.status, invoice?.amount_minor, invoice?.currency]);

  // A coin outside the common list stays visible when it is the selected one.
  const selectedIsOther = cryptos.some((c) => c.id === currency && !c.common);

  const create = async (e) => {
    e.preventDefault();
    primeSound();
    if (cryptoOff) return;
    const amt = Number(amountUsd);
    if (!Number.isFinite(amt) || amt <= 0) { setErr('Enter a valid amount in USD.'); return; }
    setErr(''); setBusy(true);
    try {
      const d = await post('/api/deposits', { amount_usd: amt, currency });
      playChime('success');
      setInvoice(d.deposit);
      setHist((h) => [d.deposit, ...h.filter((x) => x.id !== d.deposit.id)]);
      setAmountUsd('');
      // Bring the new invoice (address and QR) into view on desktop and mobile.
      setTimeout(() => invoiceRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 150);
      toast(`Deposit invoice ready — ${fmtCrypto(d.deposit.currency, d.deposit.amount_minor)} ${CUR[d.deposit.currency]?.fmt} to the address.`, 'success');
    } catch (x) {
      if (isDepositMaintenanceError(x)) maint.markMaintenance('crypto', x.message);
      setErr(x.message);
    } finally { setBusy(false); }
  };

  // Task 3 — real clipboard write with a legacy textarea fallback, and an honest
  // success/failure state instead of the old faked "Copied".
  const copyAddr = async () => {
    const addr = invoice?.address;
    if (!addr) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(addr);
      ok = true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = addr;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch { ok = false; }
    }
    setCopyState(ok ? 'ok' : 'err');
    setTimeout(() => setCopyState(null), ok ? 1600 : 3000);
  };

  const cum = CUR[invoice?.currency] || { label: invoice?.currency, short: invoice?.currency, chain: '', fmt: invoice?.currency, decimals: 8 };
  // A partial ('in_progress') invoice is STILL payable — keep the address live.
  const awaiting = !!invoice && ['pending', 'in_progress'].includes(invoice.status);
  const pending = invoice && invoice.status === 'pending';
  const expiry = pending ? invoice.expires_at : null;
  const expired = expiry && expiry < now;

  return (
    <>
      <header className="cx-page-head">
        <span className="cx-kicker">Add funds · Crypto</span>
        <h1 className="page-title">Deposit</h1>
        <p className="page-sub">
          Pay in USD with crypto — credited to your wallet in INR at {fmtRateINR(rate)} per 1 USD.
          {sim && <span className="badge badge-warn" style={{ marginLeft: 10 }}>Simulated</span>}
        </p>
      </header>
      <p className="faint" style={{ fontSize: '0.85rem', marginTop: -8 }}>
        Deposits are generally non-withdrawable. Read the <Link to="/refund-policy" className="muted">Refund &amp; Payment Policy</Link> before paying.
      </p>
      <DepositMaintenanceBanner status={maint.crypto} label="Crypto" />

      <div className="flex wrap" style={{ gap: 8, marginBottom: 16 }}>
        <button type="button" className={`btn ${poly ? 'btn-outline' : 'btn-primary'}`} onClick={() => setPoly(false)}>Crypto coins</button>
        <button type="button" className={`btn ${poly ? 'btn-primary' : 'btn-outline'}`} onClick={() => setPoly(true)}>
          USDT (Polygon) <span className="badge badge-warn" style={{ marginLeft: 6 }}>SOON</span>
        </button>
      </div>

      {poly && (
        // Coming soon: a blurred placeholder made of empty blocks. No address, QR or
        // other real data is ever loaded or rendered here.
        <div style={{ maxWidth: 520, position: 'relative' }} aria-label="USDT (Polygon) deposits are coming soon">
          <div className="card" aria-hidden="true" style={{ filter: 'blur(7px)', opacity: 0.75, pointerEvents: 'none', userSelect: 'none' }}>
            <div className="card-label">1. Send USDT on the Polygon network</div>
            <div style={{ width: 200, height: 200, margin: '12px auto', borderRadius: 12, background: 'rgba(148,163,184,0.35)' }} />
            <div style={{ height: 14, borderRadius: 7, background: 'rgba(148,163,184,0.35)', margin: '10px 0' }} />
            <div style={{ height: 14, width: '70%', borderRadius: 7, background: 'rgba(148,163,184,0.25)', marginBottom: 14 }} />
            <div style={{ height: 40, borderRadius: 10, background: 'rgba(148,163,184,0.3)' }} />
          </div>
          <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6, textAlign: 'center', padding: 16 }}>
            <span className="badge badge-warn" style={{ fontSize: '0.8rem' }}>SOON</span>
            <strong style={{ fontSize: '1.5rem' }}>Coming Soon</strong>
            <span className="faint" style={{ fontSize: '0.85rem' }}>USDT (Polygon) deposits will be available shortly.</span>
          </div>
        </div>
      )}

      <div className="deposit-layout" style={poly ? { display: 'none' } : undefined}>
        {/* Left column */}
        <div className="stack" style={{ gap: 16 }}>
          <div className="card">
            <div className="card-label">Select currency</div>
            <div className="stack" style={{ marginTop: 12 }}>
              {(showOther || selectedIsOther ? cryptos : cryptos.filter((c) => c.common)).map((c) => (
                <button key={c.id} type="button"
                  className={`btn ${currency === c.id ? 'btn-primary' : 'btn-outline'}`}
                  style={{ width: '100%', justifyContent: 'flex-start' }}
                  onClick={() => setCurrency(c.id)}>
                  <span className="flex between" style={{ width: '100%' }}>
                    <span>{CUR[c.id]?.label}</span>
                    <span className="flex">
                      {c.hot && <span className="badge badge-hot">HOT</span>}
                      {c.short}
                    </span>
                  </span>
                </button>
              ))}
              {!showOther && cryptos.some((c) => !c.common) && (
                <button type="button" className="btn btn-outline" style={{ width: '100%', justifyContent: 'center' }}
                  onClick={() => setShowOther(true)}>
                  Other ({cryptos.filter((c) => !c.common).length} more coins)
                </button>
              )}
              {showOther && !selectedIsOther && (
                <button type="button" className="btn btn-ghost" style={{ width: '100%', justifyContent: 'center' }}
                  onClick={() => setShowOther(false)}>
                  Show less
                </button>
              )}
            </div>
            <p className="muted mt" style={{ fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: 6 }}>
              <Icon name="globe" size={14} /> {CUR[currency]?.chain}. Credited at {fmtRateINR(rate)} per 1 USD.
            </p>
          </div>

          <div className="card">
            <form onSubmit={create}>
              <label className="label">Amount (USD)</label>
              <input className="input" type="number" min="0.01" step="0.01" value={amountUsd}
                onChange={(e) => setAmountUsd(e.target.value)} placeholder="0.00" />
              {amountUsd && Number(amountUsd) > 0 && (
                (() => { // mirror the backend: cents → paise = round(usd×100) × rate
                  const paise = Math.round(Number(amountUsd) * 100) * rate;
                  return (
                    <div className="muted" style={{ fontSize: '0.9rem', marginTop: 8 }}>
                      <Icon name="coins" size={14} style={{ verticalAlign: '-2px' }} />{' '}
                      ≈ <b style={{ color: 'var(--text)' }}>{fmtInr(paise)}</b> credited
                    </div>
                  );
                })()
              )}
              {err && <div className="field-error"><Icon name="alert" size={15} /> {err}</div>}
              <button className="btn btn-primary" style={{ width: '100%', marginTop: 16 }} disabled={busy || cryptoOff}>
                {busy ? 'Creating invoice…' : 'Create Deposit Invoice'}
              </button>
            </form>
          </div>
        </div>

        {/* Right column — reopened invoice */}
        <div className="card" ref={invoiceRef} style={{ display: 'flex', flexDirection: 'column', minHeight: 320 }}>
          {!invoice ? (
            <div className="empty" style={{ margin: 'auto', padding: 48 }}>
              <div className="empty-icon" style={{ color: 'var(--accent-2)', background: 'rgba(196,31,54,0.08)', border: '1px solid rgba(196,31,54,0.25)' }}>
                <Icon name="coins" size={26} stroke={1.5} />
              </div>
              <div className="empty-text">No active invoice</div>
              <div className="empty-sub">Create an invoice to see a deposit address and QR code.</div>
            </div>
          ) : (
            <>
              <div className="flex between wrap">
                <div>
                  <div className="card-label">Deposit {cum.label}</div>
                  <div className="card-value" style={{ fontSize: '1.7rem' }}>
                    {invoice.amount_minor > 0 ? (
                      <>
                        {fmtCrypto(invoice.currency, invoice.amount_minor)}{' '}
                        <span className="faint" style={{ fontSize: '1rem' }}>{cum.fmt}</span>
                      </>
                    ) : fmtUsd((invoice.amount_usd || 0) / 100)}
                  </div>
                  <div className="muted" style={{ fontSize: '0.88rem' }}>
                    {pending
                      ? `≈ ${fmtUsd((invoice.amount_usd || 0) / 100)} · expected credit ${fmtInr(Math.round((invoice.amount_usd || 0) * rate))}`
                      : invoice.status === 'in_progress'
                        ? `≈ ${fmtInr(invoice.amount_inr || 0)} credited so far${invoice.amount_usd ? ` of ${fmtUsd(invoice.amount_usd / 100)}` : ''}`
                        : `≈ ${fmtInr(invoice.amount_inr || 0)} credited`}
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  {pending && (
                    <div className={`badge ${expired ? 'badge-danger' : 'badge-info'}`}>
                      <span className="dot" style={{ background: expired ? 'var(--danger)' : 'var(--warn)' }} />
                      {expired ? 'Expired' : clockTil(expiry)}
                    </div>
                  )}
                  {!pending && (
                    <div className={`badge ${invoice.status === 'confirmed' ? 'badge-success' : invoice.status === 'in_progress' ? 'badge-info' : 'badge-muted'}`}>
                      <span className="dot" style={{ background: invoice.status === 'confirmed' ? 'var(--success)' : invoice.status === 'in_progress' ? 'var(--info)' : 'var(--faint)' }} />
                      {invoice.status === 'confirmed' ? 'Confirmed' : invoice.status === 'in_progress' ? 'Partially received' : invoice.status}
                    </div>
                  )}
                </div>
              </div>

              {/* Payment status — PENDING is never labeled "confirmed" */}
              {awaiting && (
                <div className="payment-status pending" role="status" aria-live="polite">
                  <span className="dot pulse" style={{ background: expired ? 'var(--danger)' : 'var(--warn)' }} />
                  {expired
                    ? 'Invoice expired — no payment received. Create a new deposit.'
                    : invoice.status === 'in_progress'
                      ? 'Partial payment received — the rest is still due. The address stays valid.'
                      : 'Waiting for payment. Your wallet is credited the moment the payment is confirmed.'}
                </div>
              )}
              {!awaiting && invoice.status === 'confirmed' && (
                <div className="payment-status confirmed">
                  <span className="dot" style={{ background: 'var(--success)' }} />
                  Payment received and wallet credited.
                </div>
              )}

              {awaiting && (
                <div className="qr-section">
                  {qrDataUrl ? (
                    <img src={qrDataUrl} alt="Deposit QR code" className="qr-img" />
                  ) : (
                    <div className="qr-placeholder">
                      <Icon name="qr" size={32} stroke={1.3} />
                    </div>
                  )}

                  <div className="card" style={{ marginTop: 14, background: 'var(--bg-elev)', boxShadow: 'none' }}>
                    <div className="row-label mb" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      Send {cum.fmt} to this address
                    </div>
                    <div className="flex" style={{ gap: 8 }}>
                      <code className="input mono inline-code" style={{ fontSize: '0.88rem', flex: 1 }}>{invoice.address}</code>
                      <button className="btn btn-outline btn-sm" onClick={copyAddr}
                        style={{ whiteSpace: 'nowrap', minWidth: 78 }}
                        aria-live="polite"
                        aria-label="Copy deposit address">
                        {copyState === 'err' ? (
                          <><Icon name="alert" size={14} /> Failed</>
                        ) : copyState === 'ok' ? (
                          <><Icon name="check" size={14} stroke={2.5} /> Copied</>
                        ) : (
                          <><Icon name="copy" size={14} /> Copy</>
                        )}
                      </button>
                    </div>
                    <p className="muted mt" style={{ fontSize: '0.86rem', display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                      <Icon name="lock" size={14} style={{ marginTop: 3, flexShrink: 0 }} />
                      <span>Send the exact amount. Your wallet is credited automatically once confirmed
                        {invoice.is_simulated ? ' (simulated)' : ' on-chain'}.</span>
                    </p>
                    {sim && !invoice.is_simulated && (
                      <div className="faint" style={{ fontSize: '0.82rem', marginTop: 6 }}>Simulation mode — test address only, no real funds tracked.</div>
                    )}
                  </div>
                </div>
              )}

              {/* Verified receipt on a confirmed deposit — real crypto amount + tx */}
              {invoice.status === 'confirmed' && (
                <div className="card" style={{ marginTop: 14, background: 'var(--bg-elev)', boxShadow: 'none' }}>
                  <div className="row-label mb">Verified receipt</div>
                  <div className="stack" style={{ gap: 6, fontSize: '0.88rem' }}>
                    {invoice.received_minor > 0 && (
                      <div className="flex between">
                        <span className="muted">Received</span>
                        <b>{fmtCrypto(invoice.currency, invoice.received_minor)} {cum.fmt}</b>
                      </div>
                    )}
                    {invoice.tx_hash && (
                      <div className="flex between" style={{ gap: 12, alignItems: 'flex-start' }}>
                        <span className="muted" style={{ flexShrink: 0 }}>Transaction</span>
                        <code className="mono faint" style={{ wordBreak: 'break-all', textAlign: 'right', fontSize: '0.8rem' }} title={invoice.tx_hash}>
                          {invoice.tx_hash}
                        </code>
                      </div>
                    )}
                    <div className="flex between">
                      <span className="muted">Network</span>
                      <span>{cum.chain}</span>
                    </div>
                  </div>
                </div>
              )}

              <button className="btn btn-ghost btn-sm" style={{ marginTop: 12, alignSelf: 'flex-end' }}
                onClick={() => { setInvoice(null); setCopyState(null); }}>
                <Icon name="close" size={13} stroke={2.2} /> Close invoice
              </button>

              <div className="divider" />

              <h3 style={{ fontWeight: 800, color: 'var(--text)', marginBottom: 12 }}>Deposit history</h3>
              {hist.length === 0 ? (
                <p className="faint" style={{ fontSize: '0.9rem' }}>No deposits yet.</p>
              ) : (
                <div className="table-wrap" style={{ border: 'none' }}>
                  <table className="resp-table">
                    <thead><tr><th>Amount</th><th>Coin</th><th>Status</th><th>When</th></tr></thead>
                    <tbody>
                      {hist.map((d) => {
                        const dr = CUR[d.currency] || { short: d.currency, decimals: 8 };
                        const reopenable = ['pending', 'in_progress'].includes(d.status);
                        return (
                          <tr key={d.id}
                            onClick={() => openInvoice(d.id)}
                            style={{ cursor: 'pointer' }}
                            title={reopenable ? 'Open this invoice' : 'View details'}>
                            <td data-label="Amount">
                              {d.status === 'in_progress' || d.status === 'confirmed'
                                ? (d.received_minor > 0
                                  ? `${fmtCrypto(d.currency, d.received_minor)} ${dr.short}`
                                  : fmtUsd((d.amount_usd || 0) / 100))
                                : fmtUsd((d.amount_usd || 0) / 100)}
                              <div className="faint" style={{ fontSize: '0.78rem' }}>
                                {d.status === 'confirmed' ? `≈ ${fmtInr(d.amount_inr)} credited` : `≈ ${fmtInr(Math.round((d.amount_usd || 0) * rate))} expected`}
                              </div>
                            </td>
                            <td data-label="Coin">
                              <span className="flex" style={{ gap: 4, flexWrap: 'wrap' }}>
                                {dr.short}
                                {invoice?.id === d.id && <span className={`badge ${awaiting ? 'badge-info' : 'badge-muted'}`}>open</span>}
                                {d.is_simulated && <span className="badge badge-muted" style={{ fontSize: '0.65rem' }}>SIM</span>}
                              </span>
                              {d.tx_hash && <div className="mono faint" style={{ fontSize: '0.7rem', maxWidth: 130, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={d.tx_hash}>{d.tx_hash}</div>}
                            </td>
                            <td data-label="Status">
                              <span className={`badge ${d.status === 'confirmed' ? 'badge-success' : d.status === 'pending' ? 'badge-warn' : d.status === 'in_progress' ? 'badge-info' : 'badge-muted'}`}>
                                <span className="dot" style={{ background: d.status === 'confirmed' ? 'var(--success)' : d.status === 'pending' ? 'var(--warn)' : d.status === 'in_progress' ? 'var(--info)' : 'var(--faint)' }} />
                                {d.status === 'in_progress' ? 'partial' : d.status}
                              </span>
                            </td>
                            <td data-label="When" className="faint">{timeAgo(d.created_at)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}