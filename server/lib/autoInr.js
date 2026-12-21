// ---------------------------------------------------------------------------
// Automatic INR (UPI) gateway.
//
// Customers pay inside InstaSMM's own checkout (QR + UPI app button). The
// payment partner's name and website are never sent to the browser.
//
// A wallet is credited ONLY when all of these hold, inside one transaction:
//   1. the notice carries a valid HMAC-SHA256 signature (or, for the polling
//      path, the partner's own status endpoint says "success"),
//   2. the order id was created by us and is bound to this deposit,
//   3. the amount equals what we asked the partner to collect,
//   4. the 12-digit UTR has never been used before,
//   5. the deposit is still open (pending / awaiting_verification).
// Each deposit is credited once. Anything else is logged for the operator.
//
// Configuration (environment only, never committed):
//   FAMGATEWAY_API_KEY        required. Without it the gateway is off.
//   FAMGATEWAY_AUTO_CREDIT    "false" turns crediting off (default on).
//   PUBLIC_BASE_URL           where the partner sends the webhook / redirect.
// ---------------------------------------------------------------------------
import { createHmac, timingSafeEqual } from 'node:crypto';
import { claimInrReference, INR_REFERENCE_CLAIM_SCHEMA } from './inrReferenceClaims.js';
import { logSecurity } from '../middleware/auth.js';

const API_BASE = () => process.env.FAMGATEWAY_API_URL || 'https://famgateway.in';
const WINDOW_MS = 10 * 60_000;          // the partner's order lifetime (fallback)
const MAX_OVERPAY_PAISE = 100;          // the partner may reserve up to ₹1 extra to tell payments apart

export function autoInrSettings(env = process.env) {
  return {
    enabled: Boolean(env.FAMGATEWAY_API_KEY),
    autoCredit: env.FAMGATEWAY_AUTO_CREDIT !== 'false',
    apiKey: env.FAMGATEWAY_API_KEY || '',
    publicUrl: (env.PUBLIC_BASE_URL || 'https://instasmm.store').replace(/\/+$/, ''),
  };
}

export function initializeAutoInr(db) {
  db.exec(INR_REFERENCE_CLAIM_SCHEMA);
  db.exec(`CREATE TABLE IF NOT EXISTS auto_inr_payments (
    order_id TEXT PRIMARY KEY,
    deposit_id BIGINT NOT NULL REFERENCES inr_deposits(id),
    upi_intent TEXT NOT NULL,
    amount_paise BIGINT NOT NULL,
    payable_paise BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    utr TEXT UNIQUE,
    credited_at BIGINT,
    created_at BIGINT NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_auto_inr_deposit ON auto_inr_payments(deposit_id)');
}

// "199", "199.0", 199, "199.00" -> paise. Anything else is null (never guessed).
export function amountToPaise(v) {
  if (typeof v === 'number') v = String(v);
  if (typeof v !== 'string' || !/^\d{1,9}(\.\d{1,2})?$/.test(v.trim())) return null;
  const [w, f = ''] = v.trim().split('.');
  const p = Number(w) * 100 + Number(f.padEnd(2, '0'));
  return Number.isSafeInteger(p) && p > 0 ? p : null;
}

export function validSignature(raw, signature, key) {
  if (!key || !Buffer.isBuffer(raw) || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature.trim())) return false;
  const expected = createHmac('sha256', key).update(raw).digest('hex');
  const given = signature.trim().toLowerCase();
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

// "15-10-2026 17:10:00" (IST) -> epoch ms, or null.
function parseIst(s) {
  const m = /^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const t = Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +m[6]) - (5.5 * 3600_000);
  return Number.isFinite(t) ? t : null;
}

const ORDER_ID = /^[A-Za-z0-9_-]{4,64}$/;
const UPI_INTENT = /^upi:\/\/pay\?[^\s]{10,1500}$/;

async function call(url, init, transport) {
  return transport(url, { redirect: 'error', signal: AbortSignal.timeout(15_000), ...init });
}

/** Create (or return the still-open) payment for a deposit. Throws a generic Error on any problem. */
export async function createAutoPayment(db, deposit, settings = autoInrSettings(), transport = fetch, now = Date.now()) {
  if (!settings.enabled) throw new Error('Automatic INR is not configured.');
  const open = db.prepare('SELECT * FROM auto_inr_payments WHERE deposit_id=? AND credited_at IS NULL AND expires_at>? ORDER BY created_at DESC').get(deposit.id, now);
  if (open) return open;
  const total = Number(deposit.total_paise);
  const res = await call(`${API_BASE()}/api/create-order`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': settings.apiKey },
    body: JSON.stringify({
      amount: Number((total / 100).toFixed(2)),
      redirect_url: settings.publicUrl,
      webhook_url: `${settings.publicUrl}/api/auto-inr-webhook`,
      customer_name: `deposit-${deposit.id}`,
    }),
  }, transport);
  if (!res.ok) throw new Error(`gateway http ${res.status}`);
  const body = await res.json();
  const d = body && body.status === 'success' ? body.data : null;
  const requested = amountToPaise(d?.amount);
  const payable = amountToPaise(d?.payable_amount ?? d?.amount);
  if (!d || !ORDER_ID.test(String(d.order_id || '')) || !UPI_INTENT.test(String(d.upi_intent || ''))
    || requested !== total || payable === null || payable < total || payable > total + MAX_OVERPAY_PAISE) {
    throw new Error('gateway returned inconsistent payment details');
  }
  const expires = parseIst(d.expires_at_ist) ?? now + WINDOW_MS;
  db.prepare('INSERT INTO auto_inr_payments (order_id,deposit_id,upi_intent,amount_paise,payable_paise,expires_at,created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT (order_id) DO NOTHING')
    .run(String(d.order_id), deposit.id, String(d.upi_intent), total, payable, Math.min(expires, now + 30 * 60_000), now);
  return db.prepare('SELECT * FROM auto_inr_payments WHERE order_id=?').get(String(d.order_id));
}

export function autoPaymentFor(db, depositId, now = Date.now()) {
  try {
    return db.prepare('SELECT * FROM auto_inr_payments WHERE deposit_id=? ORDER BY created_at DESC').get(depositId) || null;
  } catch { return null; }
}

/** Ask the partner for the public status of an order (no secret needed). */
export async function fetchStatus(orderId, transport = fetch) {
  const res = await call(`${API_BASE()}/api/checkout-status.php?order_id=${encodeURIComponent(orderId)}`, { method: 'GET' }, transport);
  if (!res.ok) throw new Error(`gateway http ${res.status}`);
  const j = await res.json();
  return j && typeof j === 'object' ? j : {};
}

// Credit exactly once. Mirrors the other signed-gateway path: reference claim,
// status transition and wallet arithmetic share one transaction.
function creditDeposit(db, binding, utr, now = Date.now()) {
  const deposit = db.prepare('SELECT * FROM inr_deposits WHERE id=?').get(binding.deposit_id);
  if (!deposit) return { status: 404, error: 'Deposit not found.' };
  const credit = Number(deposit.credit_paise);
  if (!Number.isSafeInteger(credit) || credit <= 0 || Number(deposit.total_paise) !== Number(binding.amount_paise)) {
    return { status: 409, error: 'Payment does not match the deposit.' };
  }
  db.exec('BEGIN');
  try {
    const reused = db.prepare('SELECT id FROM inr_deposits WHERE payment_ref=? AND id<>?').get(utr, deposit.id);
    if (reused) { db.exec('ROLLBACK'); return { status: 409, error: 'This UTR has already been used.' }; }
    if (!claimInrReference(db, utr, deposit.id, now)) {
      const ex = db.prepare('SELECT deposit_id FROM inr_reference_claims WHERE reference=?').get(String(utr).toUpperCase());
      db.exec('ROLLBACK');
      return Number(ex?.deposit_id) === Number(deposit.id) ? { status: 200, received: true, credited: false } : { status: 409, error: 'This UTR has already been used.' };
    }
    const claimed = db.prepare('UPDATE auto_inr_payments SET utr=?, credited_at=? WHERE order_id=? AND credited_at IS NULL').run(utr, now, binding.order_id);
    if (!claimed.changes) { db.exec('ROLLBACK'); return { status: 200, received: true, credited: false }; }
    const upd = db.prepare("UPDATE inr_deposits SET status='verified', payment_ref=?, invoice_ref=?, verified_at=?, verify_note=? WHERE id=? AND status IN ('pending','awaiting_verification')")
      .run(utr, binding.order_id, now, 'Automatic UPI confirmation', deposit.id);
    if (!upd.changes) {
      db.exec('ROLLBACK');
      try { logSecurity(deposit.user_id, null, 'auto_inr_success_on_closed_deposit', 'auto-inr', `deposit #${deposit.id}; utr ${utr}`); } catch { /* best effort */ }
      return { status: 200, received: true, credited: false };
    }
    db.prepare('UPDATE users SET wallet_balance=wallet_balance+? WHERE id=?').run(credit, deposit.user_id);
    const user = db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(deposit.user_id);
    db.prepare("INSERT INTO transactions (user_id,type,amount_inr,balance_after,ref_id,meta_json,created_at) VALUES (?,'deposit',?,?,?,?,?)")
      .run(deposit.user_id, credit, Number(user.wallet_balance), deposit.id, JSON.stringify({ method: 'auto_inr', order_id: binding.order_id, utr, total_paise: Number(binding.amount_paise) }), now);
    db.exec('COMMIT');
    return { status: 200, received: true, credited: true };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

/**
 * Shared decision: is this a real, matching, successful payment? Both entry
 * points (signed notice, status polling) go through it.
 */
async function settle(db, binding, claim, settings, transport) {
  if (!settings.autoCredit) return { status: 503, error: 'Automatic credit is paused.' };
  if (binding.credited_at) return { status: 200, received: true, credited: false };
  const utr = String(claim.utr || '');
  if (!/^\d{12}$/.test(utr)) return { status: 400, error: 'Missing or invalid UTR.' };
  const paid = amountToPaise(claim.payable ?? claim.amount);
  if (paid === null || (paid !== Number(binding.payable_paise) && paid !== Number(binding.amount_paise))) {
    try { logSecurity(null, null, 'auto_inr_amount_mismatch', 'auto-inr', `order ${binding.order_id}; got ${paid}; expected ${binding.payable_paise}`); } catch { /* best effort */ }
    return { status: 409, error: 'Amount does not match.' };
  }
  // Confirm with the partner before touching the wallet; a forged or replayed
  // notice cannot pass this.
  let st;
  try { st = await fetchStatus(binding.order_id, transport); } catch { return { status: 503, error: 'Could not confirm the payment yet.' }; }
  if (st.status !== 'success' || (st.order_id && st.order_id !== binding.order_id)) return { status: 409, error: 'Payment is not confirmed.' };
  if (st.utr && String(st.utr) !== utr) return { status: 409, error: 'Payment reference mismatch.' };
  const seen = amountToPaise(st.amount);
  if (seen !== null && seen !== Number(binding.payable_paise) && seen !== Number(binding.amount_paise)) return { status: 409, error: 'Amount does not match.' };
  return creditDeposit(db, binding, utr);
}

export async function processAutoWebhook(db, raw, signature, settings = autoInrSettings(), transport = fetch) {
  // Authenticate first: an unsigned caller learns nothing about our setup.
  if (!validSignature(raw, signature, settings.apiKey)) return { status: 401, error: 'Invalid webhook signature.' };
  let p;
  try { p = JSON.parse(raw.toString('utf8')); } catch { return { status: 400, error: 'Invalid JSON.' }; }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { status: 400, error: 'Invalid payload.' };
  if (p.event !== 'payment.success' || p.status !== 'success') return { status: 200, received: true, credited: false };
  if (typeof p.order_id !== 'string' || !ORDER_ID.test(p.order_id)) return { status: 400, error: 'Invalid order id.' };
  const binding = db.prepare('SELECT * FROM auto_inr_payments WHERE order_id=?').get(p.order_id);
  if (!binding) {
    try { logSecurity(null, null, 'auto_inr_unknown_order', 'auto-inr', `order ${String(p.order_id).slice(0, 40)}`); } catch { /* best effort */ }
    return { status: 404, error: 'Payment not found.' };
  }
  return settle(db, binding, { utr: p.utr, payable: p.payable_amount ?? p.amount }, settings, transport);
}

// Polling path: the customer's screen asks for the status of its own deposit.
const lastPoll = new Map();
export async function refreshAutoDeposit(db, depositId, settings = autoInrSettings(), transport = fetch, now = Date.now()) {
  if (!settings.enabled) return { checked: false };
  const dep = db.prepare('SELECT status FROM inr_deposits WHERE id=?').get(depositId);
  if (!dep || !['pending', 'awaiting_verification'].includes(dep.status)) return { checked: false };
  if (now - (lastPoll.get(depositId) || 0) < 5000) return { checked: false };
  lastPoll.set(depositId, now);
  const rows = db.prepare('SELECT * FROM auto_inr_payments WHERE deposit_id=? AND credited_at IS NULL ORDER BY created_at DESC LIMIT 3').all(depositId);
  for (const b of rows) {
    let st;
    try { st = await fetchStatus(b.order_id, transport); } catch { continue; }
    if (st.status === 'success' && st.utr) {
      const out = await settle(db, b, { utr: String(st.utr), payable: st.amount }, settings, transport);
      return { checked: true, credited: out.credited === true };
    }
  }
  return { checked: true, credited: false };
}
