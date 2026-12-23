import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import QRCode from 'qrcode';
import { get, post } from '../../api.js';
import { useToast, fmtInrExact as fmtInr, Icon, timeAgo } from '../../ui.jsx';
import {
  SURCHARGE_BPS, INR_MIN_CREDIT_PAISE, inrCreditPaise, inrSurchargePaise, inrTotalPaise, depositErrorMessage,
} from '../../lib/inrPayments.js';
import { useDepositMaintenance, isDepositMaintenanceError } from '../../lib/depositMaintenance.js';
import { playChime, primeSound } from '../../lib/sound.js';
import DepositMaintenanceBanner from '../../lib/DepositMaintenanceBanner.jsx';
import { useAuth } from '../../contexts/AuthContext.jsx';

// ---------------------------------------------------------------------------
// INSTA SMM GATEWAY — INR deposit page (customer side).
//
// Documented flow: the server creates a unique order ID and the UPI
// payment URI; this page shows the QR and the total to pay. The customer
// pays, then presses "I Have Paid", which RECORDS A CLAIM ONLY.
//
// The wallet is credited only when the payment gateway confirms the real
// payment automatically (webhook, plus status polling), exactly once, with
// the CREDIT amount.
// Automatic verification is not implemented: the provider's verification
// contract is undocumented, so no automatic crediting exists anywhere.
//
// This page never sees the API key, never decides a payment succeeded,
// and never sends an amount the server did not compute.
// ---------------------------------------------------------------------------

// Automated checkout is not connected. The pay() handler below is inert.
const GATEWAY_CONNECTED = false;

// Quick-pick amounts, in rupees (the panel stores money as integer paise).
const PRESETS = [500, 1000, 2500, 5000, 10000];

const INR_STATUS = {
  pending: ['badge-warn', 'var(--warn)', 'Awaiting payment'],
  awaiting_verification: ['badge-info', 'var(--info)', 'Payment confirming'],
  verified: ['badge-success', 'var(--success)', 'Verified — credited'],
  denied: ['badge-danger', 'var(--danger)', 'Not verified'],
  expired: ['badge-danger', 'var(--danger)', 'Expired (24h)'],
};

// The whole journey at a glance. `step` is the 1-based position.
// The gateway deposit credits itself, so there is no admin step.
const FLOW_AUTO = ['Choose amount', 'Pay by UPI', 'Wallet credited'];
function FlowSteps({ steps, step, denied }) {
  return (
    <ol className="vc-flow" style={{ '--vc-flow-cols': steps.length }} aria-label="Deposit steps">
      {steps.map((label, i) => {
        const n = i + 1;
        const done = n < step || (n === step && step === steps.length);
        const current = n === step && step < steps.length;
        const failedAt = steps.length;
        const cls = `vc-flow-step${done ? ' done' : ''}${current ? ' current' : ''}${denied && n === failedAt ? ' failed' : ''}`;
        return (
          <li key={label} className={cls} aria-current={current ? 'step' : undefined}>
            <span className="vc-flow-dot" aria-hidden="true">{done ? '✓' : n}</span>
            <span className="vc-flow-label">{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

// Three-step progress for a claimed deposit: claimed → confirming → credited.
function ReviewTrack({ status }) {
  const steps = [
    { label: 'Payment claimed', done: true, current: false },
    { label: 'Payment confirming', done: status === 'verified', current: status === 'awaiting_verification' },
    { label: 'Wallet credited', done: status === 'verified', current: false },
  ];
  return (
    <ol className="vc-track" aria-label="Deposit progress">
      {steps.map((st, i) => (
        <li key={st.label} className={`vc-track-step${st.done ? ' done' : ''}${st.current ? ' current' : ''}`}>
          <span className="vc-track-dot" aria-hidden="true">{st.done ? '✓' : i + 1}</span>
          <span>{st.label}</span>
        </li>
      ))}
    </ol>
  );
}

function useReducedMotion() {
  const [reduced, setReduced] = useState(
    () => typeof window !== 'undefined'
      && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  );
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!mq) return undefined;
    const on = (e) => setReduced(e.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return reduced;
}

export default function VcDeposit() {
  const toast = useToast();
  const { refresh: refreshUser } = useAuth();
  const reduced = useReducedMotion();
  const lastStatus = useRef(null);
  const [rupees, setRupees] = useState('');
  const [tilt, setTilt] = useState({ x: 0, y: 0 });
  const cardRef = useRef(null);
  const qrRef = useRef(null);                       // scrolled into view once the QR exists

  // Workflow state. `active` is the deposit record currently shown;
  // `hist` is the client's own request history. Server truth only —
  // the UI never invents, caches, or derives a credit itself.
  const [active, setActive] = useState(null);
  const [hist, setHist] = useState([]);
  const [busy, setBusy] = useState(false);          // creating a request
  const [claimBusy, setClaimBusy] = useState(false); // recording a claim
  const [err, setErr] = useState('');
  const [agreed, setAgreed] = useState(false);      // customer accepted the no-chargeback rule
  const [qrUrl, setQrUrl] = useState('');           // QR image for the server's UPI URI
  // Maintenance switch for INR. Blocks only starting a request or recording a claim.
  const maint = useDepositMaintenance();
  const inrOff = maint.inr.maintenance;

  // Money math — all integer paise, from the shared INR helpers (the
  // single source of truth). The customer picks how much wallet CREDIT
  // they want; there is currently no customer surcharge (0%), so the
  // final payable equals the credit. The wallet is credited the CREDIT amount
  // only — never the total.
  const creditPaise = useMemo(() => inrCreditPaise(rupees) || 0, [rupees]);
  const surchargePaise = inrSurchargePaise(creditPaise);
  const finalPaise = inrTotalPaise(creditPaise);
  // Minimum wallet credit, shared with the server (₹1.00).
  const valid = creditPaise >= INR_MIN_CREDIT_PAISE;

  const load = async () => {
    const d = await get('/api/deposits/inr');
    setHist(d.deposits);
    return d.deposits;
  };

  // Load history; reopen the most recent non-terminal request (the
  // same pattern the crypto deposit page uses for pending invoices).
  useEffect(() => {
    (async () => {
      try {
        const deposits = await load();
        const open = deposits.find((d) => ['pending', 'awaiting_verification'].includes(d.status));
        if (open) setActive(open);
      } catch (x) { setErr(depositErrorMessage(x)); }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // While a gateway request is open, ask the server every 5 seconds. The
  // server checks FamGateway and credits the wallet itself, so a payment is
  // confirmed even if the signed notice is late.
  useEffect(() => {
    if (!active || !['pending', 'awaiting_verification'].includes(active.status)) return undefined;
    const id = setInterval(async () => {
      try {
        const d = await get(`/api/deposits/inr/${active.id}`);
        setActive(d.deposit);
        setHist((h) => h.map((x) => (x.id === d.deposit.id ? d.deposit : x)));
      } catch { /* transient — retry next tick */ }
    }, 5000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.id, active?.status]);

  // The moment a payment becomes verified: tell the customer and reload the
  // account (wallet balance) without a logout.
  useEffect(() => {
    const prev = lastStatus.current;
    lastStatus.current = active?.status || null;
    if (prev && prev !== 'verified' && active?.status === 'verified') {
      playChime('success');
      toast(`Payment confirmed — ${fmtInr(Number(active.credit_paise))} added to your wallet.`, 'success');
      refreshUser();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.status, active?.id]);

  // Render the QR from the UPI URI the SERVER built for this order. The URI
  // is only ever read from the server response; it is never assembled here.
  useEffect(() => {
    let cancelled = false;
    const uri = active?.upi_uri;
    if (!uri) { setQrUrl(''); return undefined; }
    QRCode.toDataURL(uri, { width: 220, margin: 1, color: { dark: '#0f172a', light: '#ffffff' } })
      .then((url) => { if (!cancelled) setQrUrl(url); })
      .catch(() => { if (!cancelled) setQrUrl(''); });
    return () => { cancelled = true; };
  }, [active?.upi_uri]);

  // Bring the QR into view as soon as it is rendered, so the customer can see
  // the QR was created and scan it on desktop and mobile alike.
  useEffect(() => {
    if (!qrUrl || !qrRef.current) return undefined;
    const t = setTimeout(() => qrRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 150);
    return () => clearTimeout(t);
  }, [qrUrl]);

  // Step 1 — request a deposit. Creates a PENDING order on the server
  // (server-generated order ID, server-computed fee). Nothing is credited.
  const create = async (e) => {
    e.preventDefault();
    primeSound();
    if (inrOff) return;
    // One open request at a time: no duplicate invoices, no double payment.
    if (active && ['pending', 'awaiting_verification'].includes(active.status)) {
      const stillOpen = active.auto ? Date.now() < Number(active.auto_expires_at || 0) : !active.expired;
      if (stillOpen) {
        setErr('You already have an open payment request. Pay it, or wait for its payment window to close.');
        return;
      }
    }
    if (!valid) {
      setErr(creditPaise > 0
        ? `The minimum INR deposit is ${fmtInr(INR_MIN_CREDIT_PAISE)}.`
        : 'Enter a valid amount in ₹ (up to 2 decimal places).');
      return;
    }
    setErr(''); setBusy(true);
    try {
      const d = await post('/api/deposits/inr', { rupees: Number(rupees) });
      playChime('success');
      setActive(d.deposit);
      setHist((h) => [d.deposit, ...h.filter((x) => x.id !== d.deposit.id)]);
      setRupees('');
      if (d.deposit.checkout_url) window.location.assign(d.deposit.checkout_url);
      toast(`Deposit requested — pay ${fmtInr(d.deposit.total_paise)} (includes ${fmtInr(d.deposit.surcharge_paise)} customer surcharge).`, 'success');
    } catch (x) {
      if (isDepositMaintenanceError(x)) maint.markMaintenance('inr', x.message);
      setErr(isDepositMaintenanceError(x) ? x.message : depositErrorMessage(x));
    } finally { setBusy(false); }
  };

  // Step 2 — "I Have Paid". RECORDS A CLAIM ONLY: it transitions the
  // record to awaiting_verification and nothing else. It is never
  // treated as proof of payment and never credits the wallet — only an
  // admin verification of the actual payment can do that.
  const claim = async () => {
    if (!active || inrOff) return;
    setErr('');
    setClaimBusy(true);
    try {
      const d = await post(`/api/deposits/inr/${active.id}/claim`);
      setActive(d.deposit);
      setHist((h) => h.map((x) => (x.id === d.deposit.id ? d.deposit : x)));
      toast('Payment claimed. We are confirming it now.', 'success');
    } catch (x) {
      if (isDepositMaintenanceError(x)) maint.markMaintenance('inr', x.message);
      setErr(isDepositMaintenanceError(x) ? x.message : depositErrorMessage(x));
    } finally { setClaimBusy(false); }
  };

  // Future automated flow — unreachable while GATEWAY_CONNECTED is false.
  const pay = () => {
    if (!GATEWAY_CONNECTED || !valid) return;
  };

  // Subtle pointer-driven 3D tilt (CSS transform only). Off under
  // reduced-motion and on touch devices (no hover surface).
  const onMove = (e) => {
    if (reduced || !cardRef.current) return;
    const r = cardRef.current.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return;
    const px = (e.clientX - r.left) / r.width - 0.5;
    const py = (e.clientY - r.top) / r.height - 0.5;
    setTilt({ x: px * 9, y: -py * 9 });
  };
  const onLeave = () => { setTilt({ x: 0, y: 0 }); };
  const pickPreset = (v) => { setRupees(String(v)); };

  // What the summary shows: a valid typed amount previews
  // immediately; the open deposit (or a history selection)
  // shows when nothing is entered.
  const showCredit = valid ? creditPaise : (active ? Number(active.credit_paise) : 0);
  const showSurcharge = valid ? surchargePaise : (active ? Number(active.surcharge_paise) : 0);
  const showTotal = valid ? finalPaise : (active ? Number(active.total_paise) : 0);
  const showAny = !!active || valid;

  // Automatic gateway deposits use 3 steps. No admin step is shown.
  const steps = FLOW_AUTO;
  const flowStep = !active ? 1
    : active.status === 'pending' ? 2
    : 3;

  const st = (s) => {
    const [cls, dot, label] = INR_STATUS[s] || ['badge-muted', 'var(--faint)', s || '—'];
    return (
      <span className={`badge ${cls}`}>
        <span className="dot" style={{ background: dot }} />
        {label}
      </span>
    );
  };

  return (
    <>
      <header className="cx-page-head">
        <span className="cx-kicker">Add funds · UPI</span>
        <h1 className="page-title">Deposit in INR</h1>
        <p className="page-sub">
          Add funds with UPI through INSTA SMM GATEWAY. Your wallet is credited only after
          the payment is verified, and only with the credit amount you requested.
        </p>
      </header>
      <p className="faint" style={{ fontSize: '0.85rem', marginTop: -8 }}>
        Deposits are generally non-withdrawable. Read the <Link to="/refund-policy" className="muted">Refund &amp; Payment Policy</Link> before paying.
      </p>

      {/* Payment warning — always visible before the customer pays. */}
      <div className="vc-warn-note" role="note" aria-label="Payment warning">
        <ul>
          <li>Do not use our QR to receive funds from clients.</li>
          <li>Accounts will be suspended for policy violations.</li>
          <li>Fraudulent payments will result in legal action.</li>
        </ul>
      </div>
      <DepositMaintenanceBanner status={maint.inr} label="INR" />
      <FlowSteps steps={steps} step={flowStep} denied={active?.status === 'denied'} />

      <div className="vc-grid">
        {/* Left — display-only 3D payment card preview + amount picker */}
        <div className="stack" style={{ gap: 16 }}>
          <div className="vc-scene">
            <div
              ref={cardRef}
              className="vc-card3d"
              style={{ transform: `rotateX(${tilt.x}deg) rotateY(${tilt.y}deg)` }}
              onMouseMove={onMove}
              onMouseLeave={onLeave}
              role="img"
              aria-label="INSTA SMM GATEWAY payment card"
            >
              <div className="vc-card3d-face">
                <div className="vc-shine" />
                <div className="vc-brand">
                  <span className="vc-mark"><Icon name="coins" size={17} stroke={2} /></span>
                  <span>INSTA SMM GATEWAY</span>
                </div>
                <div>
                  <div className="vc-amount">{showAny ? fmtInr(showTotal) : '₹ —'}</div>
                  <div className="vc-amount-sub">
                    {showAny ? (SURCHARGE_BPS > 0 ? `total payable · includes ${(SURCHARGE_BPS / 100).toFixed(0)}% customer surcharge` : 'total payable · no customer surcharge') : 'enter an amount to preview'}
                  </div>
                </div>
                <div className="vc-foot">
                  <span className="vc-chip" />
                  <span className="vc-network">INR · UPI</span>
                </div>
              </div>
            </div>
          </div>

          <div className="card">
            <form onSubmit={create}>
              <div className="card-label">Select amount</div>
              <div className="vc-presets" style={{ marginTop: 12 }}>
                {PRESETS.map((v) => (
                  <button
                    key={v}
                    type="button"
                    className={`vc-preset ${Number(rupees) === v ? 'active' : ''}`}
                    onClick={() => pickPreset(v)}
                  >
                    ₹{v.toLocaleString('en-IN')}
                  </button>
                ))}
              </div>
              <label className="label" htmlFor="vc-amount">Custom amount (₹)</label>
              <input
                id="vc-amount"
                className="input"
                type="number"
                inputMode="decimal"
                min="1"
                step="0.01"
                placeholder="0"
                value={rupees}
                onChange={(e) => setRupees(e.target.value)}
              />
              <p className="faint" style={{ fontSize: '0.82rem', marginTop: 8 }}>
                Minimum deposit ₹1.00. No maximum limit.
              </p>
              {err && <div className="field-error"><Icon name="alert" size={15} /> {err}</div>}

              <label className="vc-consent" htmlFor="vc-consent">
                <input
                  id="vc-consent"
                  type="checkbox"
                  checked={agreed}
                  onChange={(e) => setAgreed(e.target.checked)}
                  disabled={inrOff}
                />
                <span>
                  I understand after the funds are added I will not ask for a fraudulent dispute or charge-back.
                </span>
              </label>

              <button type="submit" className="btn btn-primary btn-lg" style={{ width: '100%', marginTop: 14 }} disabled={busy || !valid || inrOff || !agreed}>
                {busy ? 'Requesting…' : 'PAY'}
              </button>
              {!agreed && (
                <p className="faint" style={{ fontSize: '0.78rem', marginTop: 8, lineHeight: 1.5 }}>
                  Tick the box above to enable the PAY button.
                </p>
              )}
              <p className="faint" style={{ fontSize: '0.78rem', marginTop: 8, lineHeight: 1.5 }}>
                After you request a deposit, pay with any UPI app. Your wallet receives the amount shown as credit.
              </p>
            </form>
          </div>
        </div>

        {/* Right — breakdown + open deposit + history */}
        <div className="stack" style={{ gap: 16 }}>
          <div className="card">
            <div className="card-label">Payment summary</div>
            <div className="vc-rows" style={{ marginTop: 10 }}>
              <div className="vc-row">
                <span className="vc-k"><Icon name="wallet" size={15} /> Wallet credit</span>
                <span className="vc-v">{showAny ? fmtInr(showCredit) : '—'}</span>
              </div>
              <div className="vc-row">
                <span className="vc-k">
                  <Icon name="percent" size={15} />
                  Customer surcharge
                  <span className="vc-surcharge-badge">0%</span>
                </span>
                <span className="vc-v">{showAny ? fmtInr(showSurcharge) : '—'}</span>
              </div>
            </div>
            <div className="vc-total vc-row">
              <span className="vc-k" style={{ color: 'var(--text)', fontWeight: 800 }}>Total payable</span>
              <span className="vc-v">{showAny ? fmtInr(showTotal) : '—'}</span>
            </div>
            <p className="faint" style={{ fontSize: '0.8rem', marginTop: 10, lineHeight: 1.5 }}>
              Your wallet receives the wallet credit shown above.
            </p>
          </div>

          {active && (
            <div className="card">
              <div className="flex between">
                <div className="card-label">Deposit #{active.id}</div>
                {st(active.status === 'pending' && active.expired ? 'expired' : active.status)}
              </div>

              {active.order_id && (
                <div className="vc-row" style={{ marginTop: 8 }}>
                  <span className="vc-k"><Icon name="qr" size={15} /> Order ID</span>
                  <span className="vc-v mono" style={{ wordBreak: 'break-all' }}>{active.order_id}</span>
                </div>
              )}

              {active.checkout_url && ['pending', 'awaiting_verification'].includes(active.status) && <a className="btn btn-primary" href={active.checkout_url} style={{ marginTop: 14 }}>Continue to UPI checkout</a>}
              {active.auto && ['pending', 'awaiting_verification'].includes(active.status) && (
                Date.now() < Number(active.auto_expires_at || 0) ? (
                  active.upi_uri ? (
                  <>
                    <div className="qr-section" ref={qrRef} style={{ marginTop: 14 }}>
                      {qrUrl ? (
                        <img src={qrUrl} alt={`UPI QR code to pay ${fmtInr(Number(active.total_paise))}`} className="qr-img" />
                      ) : (
                        <div className="qr-placeholder">
                          <Icon name="qr" size={32} stroke={1.3} />
                          <span className="faint" style={{ fontSize: '0.8rem' }}>Preparing QR…</span>
                        </div>
                      )}
                    </div>
                    <div className="vc-status pending" role="status" aria-live="polite" style={{ marginTop: 12 }}>
                      <span className="dot pulse" style={{ background: 'var(--warn)' }} />
                      <span>
                        Scan this QR with any UPI app and pay exactly <b>{fmtInr(Number(active.total_paise))}</b>. Your wallet is credited
                        automatically within moments of the payment — no need to press anything.
                      </span>
                    </div>
                    <p className="faint" style={{ fontSize: '0.8rem', marginTop: 10, lineHeight: 1.5 }}>
                      This payment request is valid until {new Date(Number(active.auto_expires_at)).toLocaleTimeString('en-IN', { timeStyle: 'short' })}.
                      Please pay the exact amount shown. If you already paid, keep this page open or check back shortly.
                    </p>
                  </>
                  ) : (
                    <div className="vc-status" role="alert" style={{ marginTop: 14 }}>
                      <span>
                        The payment QR for this request is not available, so it cannot be paid or credited automatically.
                        Do not send any money for this request. Create a new deposit request to pay.
                      </span>
                    </div>
                  )
                ) : (
                  <div className="vc-status" role="alert" style={{ marginTop: 14 }}>
                    <span>
                      The payment window for this request has closed, so its QR can no longer be used. If you already
                      paid, keep this page open or check back — the gateway still confirms that payment and credits your
                      wallet. Otherwise create a new deposit request.
                    </span>
                  </div>
                )
              )}
              {active.status === 'pending' && !active.auto && !active.checkout_url && !active.expired && (
                <>
                  <div className="qr-section" ref={qrRef} style={{ marginTop: 14 }}>
                    {qrUrl ? (
                      <img src={qrUrl} alt={`UPI QR code to pay ${fmtInr(Number(active.total_paise))}`} className="qr-img" />
                    ) : (
                      <div className="qr-placeholder">
                        <Icon name="qr" size={32} stroke={1.3} />
                        <span className="faint" style={{ fontSize: '0.8rem' }}>QR unavailable — use the order ID below</span>
                      </div>
                    )}
                  </div>
                  <div className="vc-status pending" role="status" aria-live="polite" style={{ marginTop: 12 }}>
                    <span className="dot pulse" style={{ background: 'var(--warn)' }} />
                    <span>
                      Pay <b>{fmtInr(Number(active.total_paise))}</b> with any UPI app and put the order ID{' '}
                      <b className="mono">{active.order_id}</b> in the payment remarks.
                    </span>
                  </div>
                  <p className="faint" style={{ fontSize: '0.8rem', marginTop: 10, lineHeight: 1.5 }}>
                    Valid for 24 hours, until {new Date(Number(active.expires_at)).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}.
                  </p>
                  <button
                    type="button"
                    className="btn btn-primary btn-lg"
                    style={{ width: '100%', marginTop: 14 }}
                    onClick={claim}
                    disabled={claimBusy || inrOff}
                  >
                    <Icon name="check" size={16} stroke={2} />
                    {claimBusy ? 'Recording…' : 'I Have Paid'}
                  </button>
                  <p className="faint" style={{ fontSize: '0.78rem', marginTop: 6, lineHeight: 1.5 }}>
                    "I Have Paid" only records your claim — it never verifies or credits anything.
                    The gateway confirms your payment and credits your wallet automatically.
                  </p>
                </>
              )}

              {active.status === 'pending' && active.expired && !active.auto && (
                <div className="vc-status" role="alert" style={{ marginTop: 14 }}>
                  <span>
                    This UPI invoice expired after 24 hours, so it can no longer be paid or claimed.
                    If you already paid it, contact support with your order ID. Otherwise, create a new deposit request.
                  </span>
                </div>
              )}

              {active.status === 'awaiting_verification' && (
                <>
                  <ReviewTrack status={active.status} />
                  <div className="vc-status pending" role="status" aria-live="polite">
                    <span className="dot pulse" style={{ background: 'var(--warn)' }} />
                    <span>
                      <b>We are confirming your payment.</b> The gateway checks it automatically, so please wait.
                      You do not need to pay or press "I Have Paid" again. Your wallet is credited
                      as soon as the payment is confirmed.
                    </span>
                  </div>
                </>
              )}

              {active.status === 'verified' && (
                <>
                <ReviewTrack status={active.status} />
                <div className="vc-status success" role="status">
                  <span className="dot" style={{ background: 'var(--success)' }} />
                  <span>
                    Payment verified. <b>{fmtInr(Number(active.credit_paise))}</b> has been credited to your wallet.
                  </span>
                </div>
                </>
              )}

              {active.status === 'denied' && (
                <div className="vc-status failed" role="alert">
                  <span className="dot" style={{ background: 'var(--danger)' }} />
                  <span>
                    Payment not verified, so no amount was credited. Contact support, or request a new
                    deposit from the amount form.
                  </span>
                </div>
              )}
            </div>
          )}

          <div className="card">
            <div className="card-label">Deposit history</div>
            {hist.length === 0 ? (
              <div className="empty" style={{ padding: '22px 10px' }}>
                <div className="empty-icon"><Icon name="coins" size={26} stroke={1.4} /></div>
                <div className="empty-text">No INR deposits yet</div>
                <div className="empty-sub">Completed requests will appear here.</div>
              </div>
            ) : (
              <div className="vc-tx-list" style={{ marginTop: 12 }}>
                {hist.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    className="vc-tx"
                    style={{ width: '100%', textAlign: 'left', cursor: 'pointer' }}
                    onClick={() => setActive(d)}
                  >
                    <span className="vc-tx-icon" style={{ color: 'var(--accent-2)' }}>
                      <Icon name="bank" size={18} stroke={1.7} />
                    </span>
                    <span className="vc-tx-main" style={{ minWidth: 0, flex: 1 }}>
                      <span className="vc-tx-amount">{fmtInr(Number(d.total_paise))}</span>
                      <span className="vc-tx-meta" style={{ display: 'block' }}>
                        credit {fmtInr(Number(d.credit_paise))} · {timeAgo(d.created_at)}
                      </span>
                    </span>
                    {st(d.status)}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
