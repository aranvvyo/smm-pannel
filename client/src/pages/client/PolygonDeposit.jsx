import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { get, post } from '../../api.js';
import { useToast, timeAgo, Icon } from '../../ui.jsx';
import { fmtInrExact } from '../../ui.jsx';

const STATUS = { credited: ['Credited', 'badge-success'], review: ['Under review', 'badge-warn'], rejected: ['Rejected', 'badge-danger'] };

// USDT on Polygon: show the address and QR, then take proof of payment.
export default function PolygonDeposit() {
  const toast = useToast();
  const [info, setInfo] = useState(null);
  const [qr, setQr] = useState('');
  const [proof, setProof] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState('');
  const [copied, setCopied] = useState(false);
  const sending = useRef(false);

  const load = () => get('/api/deposits/polygon').then(setInfo).catch((e) => setErr(e.message || 'Could not load.'));
  useEffect(() => { load(); }, []);
  useEffect(() => {
    if (!info?.address) return;
    QRCode.toDataURL(info.address, { width: 220, margin: 1, color: { dark: '#0f172a', light: '#ffffff' } }).then(setQr).catch(() => setQr(''));
  }, [info?.address]);

  const copy = async () => {
    try { await navigator.clipboard.writeText(info.address); setCopied(true); setTimeout(() => setCopied(false), 1500); }
    catch { toast('Copy failed. Select the address and copy it.', 'error'); }
  };

  const submit = async (e) => {
    e.preventDefault();
    if (sending.current) return; // one request at a time, never twice
    if (!proof.trim()) { setErr('Paste your transaction hash or Cwallet receipt link.'); return; }
    sending.current = true; setBusy(true); setErr(''); setResult(null);
    try {
      const out = await post('/api/deposits/polygon/submit', { proof: proof.trim() });
      setResult(out); setProof(''); load();
      if (out.status === 'credited') toast('Deposit credited.', 'success');
    } catch (x) { setErr(x.message || 'Could not verify the payment.'); }
    finally { sending.current = false; setBusy(false); }
  };

  if (!info) return <div className="card"><div className="faint">{err || 'Loading…'}</div></div>;

  return (
    <div className="stack" style={{ gap: 16 }}>
      <div className="card" style={{ textAlign: 'center' }}>
        <div className="card-label">1. Send USDT on the Polygon network</div>
        {qr && <img src={qr} alt="QR code of the Polygon deposit address" width={220} height={220} style={{ borderRadius: 12, margin: '12px auto', display: 'block', background: '#fff' }} />}
        <div className="mono" style={{ overflowWrap: 'anywhere', fontSize: '0.95rem' }}>{info.address}</div>
        <button type="button" className="btn btn-outline btn-sm" style={{ marginTop: 10 }} onClick={copy}>{copied ? 'Copied' : 'Copy address'}</button>
        <p className="faint" style={{ fontSize: '0.85rem', marginTop: 12 }}>
          Network: <b>Polygon (POL)</b> · Token: <b>USDT</b> · Minimum {info.min_usdt} USDT.
          Sending on any other network (Ethereum, BNB, Tron) or another token will lose the funds. Gas and transfer fees are paid by you.
        </p>
      </div>

      <form className="card" onSubmit={submit}>
        <div className="card-label">2. After paying, submit proof</div>
        <label className="label" htmlFor="poly-proof">Transaction hash, polygonscan link or Cwallet receipt link</label>
        <input id="poly-proof" className="input" value={proof} onChange={(e) => setProof(e.target.value)} placeholder="0x… or https://s.cwallet.com/…" autoComplete="off" spellCheck={false} />
        {err && <div className="field-error" role="alert" style={{ marginTop: 8 }}>{err}</div>}
        {result && <div className={result.status === 'credited' ? 'badge badge-success' : 'badge badge-warn'} role="status" style={{ marginTop: 10, whiteSpace: 'normal', height: 'auto', padding: '8px 12px' }}>{result.message}</div>}
        <button className="btn btn-primary" style={{ width: '100%', marginTop: 12 }} disabled={busy}>{busy ? 'Checking the payment…' : 'I have paid, verify'}</button>
        <p className="faint" style={{ fontSize: '0.82rem', marginTop: 10 }}>
          <Icon name="lock" size={13} /> Each payment can be submitted once. Payments we cannot match automatically are checked by our team.
        </p>
      </form>

      {info.deposits.length > 0 && (
        <div className="card">
          <div className="card-label">Your Polygon deposits</div>
          <div className="stack" style={{ marginTop: 8, gap: 8 }}>
            {info.deposits.map((d) => {
              const [label, cls] = STATUS[d.status] || [d.status, 'badge'];
              return (
                <div key={d.id} className="flex between wrap" style={{ gap: 8 }}>
                  <span>{d.usdt_micro ? `${(d.usdt_micro / 1e6).toFixed(2)} USDT` : 'Awaiting check'}{d.credit_inr ? ` → ${fmtInrExact(d.credit_inr)}` : ''}</span>
                  <span className="flex" style={{ gap: 8 }}><span className={`badge ${cls}`}>{label}</span><span className="faint">{timeAgo(d.created_at)}</span></span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
