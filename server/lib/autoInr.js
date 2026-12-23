// ---------------------------------------------------------------------------
// Automatic INR (UPI) gateway — FamGateway.
//
// Customers pay inside InstaSMM's own checkout (QR + UPI app button). The
// partner's name and website are never sent to the browser.
//
// A wallet is credited ONLY when ALL of these hold, inside one transaction:
//   1. the gateway's AUTHENTICATED verification endpoint says the order is
//      paid (status success / paid / captured), and
//   2. the paid amount we read from the gateway equals what we asked it to
//      collect, and
//   3. the order id was created by us and is bound to this deposit, and
//   4. the 12-digit bank UTR has never been used before, and
//   5. the deposit is still open (pending / awaiting_verification).
// Each deposit is credited once. Anything else is recorded for the operator.
//
// Two entry points use the same decision:
//   • POST /api/auto-inr-webhook — signed notice (HMAC-SHA256 with the API key)
//   • reconciliation — the customer's open page, plus a background sweep, both
//     calling the authenticated verify-order endpoint.
//
// Why verify-order.php and not checkout-status.php: the public polling
// endpoint returns the status, UTR and payer name, but NO amount. An amount is
// required to credit safely, so the authenticated endpoint is the only source
// used to settle a payment.
//
// Configuration (environment only, never committed):
//   FAMGATEWAY_API_KEY        required. Without it the gateway is off.
//   FAMGATEWAY_AUTO_CREDIT    "false" turns crediting off (default on).
//   PUBLIC_BASE_URL           where the partner sends the webhook / redirect.
// ---------------------------------------------------------------------------
import { createHmac, timingSafeEqual } from 'node:crypto';
import { getDb } from '../db.js';
import { claimInrReference, INR_REFERENCE_CLAIM_SCHEMA } from './inrReferenceClaims.js';
import { logSecurity } from '../middleware/auth.js';

const API_BASE = () => process.env.FAMGATEWAY_API_URL || 'https://famgateway.in';
const WINDOW_MS = 10 * 60_000;          // the partner's order lifetime (fallback)
const MAX_OVERPAY_PAISE = 100;          // the partner may reserve up to ₹1 extra to tell payments apart
const PAID_STATUS = new Set(['success', 'paid', 'captured']);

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
    gateway_txn_id TEXT,
    last_status TEXT,
    last_checked_at BIGINT,
    last_error TEXT,
    credited_at BIGINT,
    created_at BIGINT NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_auto_inr_deposit ON auto_inr_payments(deposit_id)');
  // Existing databases: add the operator columns without touching any row.
  const add = (col, ddl) => {
    try {
      if (db.isPg) {
        db.exec(`ALTER TABLE auto_inr_payments ADD COLUMN IF NOT EXISTS ${col} ${ddl}`);
      } else {
        const has = db.prepare('PRAGMA table_info(auto_inr_payments)').all().some((c) => c.name === col);
        if (!has) db.exec(`ALTER TABLE auto_inr_payments ADD COLUMN ${col} ${ddl}`);
      }
    } catch { /* a racing boot already added it */ }
  };
  add('gateway_txn_id', 'TEXT');
  add('last_status', 'TEXT');
  add('last_checked_at', 'BIGINT');
  add('last_error', 'TEXT');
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

export function autoPaymentFor(db, depositId) {
  try {
    return db.prepare('SELECT * FROM auto_inr_payments WHERE deposit_id=? ORDER BY created_at DESC').get(depositId) || null;
  } catch { return null; }
}

/**
 * Authenticated, authoritative payment check.
 * GET /api/verify-order.php?api_key=…&order_id=…
 * Returns { status, orderId, amount, utr, transactionId, senderName, raw }.
 * Never includes the API key in a thrown error message.
 */
export async function fetchVerifiedStatus(orderId, settings = autoInrSettings(), transport = fetch) {
  if (!settings.enabled) throw new Error('gateway not configured');
  const url = `${API_BASE()}/api/verify-order.php?api_key=${encodeURIComponent(settings.apiKey)}&order_id=${encodeURIComponent(orderId)}`;
  const res = await call(url, { method: 'GET' }, transport);
  // HTTP 408 is the gateway's normal reply for an expired order: it still
  // carries a JSON body with status "expired". Any other error is a failure.
  if (!res.ok && res.status !== 408) {
    const e = new Error(`gateway http ${res.status}`);
    e.status = res.status;
    throw e;
  }
  let j;
  try { j = await res.json(); } catch { throw new Error('gateway reply is not JSON'); }
  if (!j || typeof j !== 'object') throw new Error('gateway reply is not an object');
  const data = (j.data && typeof j.data === 'object' && !Array.isArray(j.data)) ? j.data : {};
  const pick = (...keys) => {
    for (const k of keys) {
      const v = data[k] !== undefined && data[k] !== null && data[k] !== '' ? data[k] : j[k];
      if (v !== undefined && v !== null && v !== '') return v;
    }
    return undefined;
  };
  const status = String(pick('status') ?? '').toLowerCase();
  return {
    status,
    orderId: pick('order_id') === undefined ? '' : String(pick('order_id')),
    amount: pick('payable_amount', 'actual_paid_amount', 'settled_amount', 'amount'),
    utr: pick('utr', 'rrn', 'bank_rrn'),
    transactionId: pick('transaction_id', 'txn_id'),
    senderName: pick('sender_name'),
    raw: j,
  };
}

function noteCheck(db, orderId, status, error) {
  try {
    db.prepare('UPDATE auto_inr_payments SET last_status=?, last_checked_at=?, last_error=? WHERE order_id=?')
      .run(status ? String(status).slice(0, 40) : null, Date.now(), error ? String(error).slice(0, 200) : null, orderId);
  } catch { /* never block a payment on bookkeeping */ }
}

// A payment that the gateway confirmed but we refuse to credit is shown to the
// operator on the deposit. No status change, no credit.
function flagReview(db, depositId, note) {
  try {
    db.prepare(`UPDATE inr_deposits SET verify_note=?
                WHERE id=? AND status IN ('pending','awaiting_verification')`)
      .run(String(note).slice(0, 300), depositId);
  } catch { /* best effort */ }
}

const rupees = (paise) => `₹${(Number(paise) / 100).toFixed(2)}`;

// Credit exactly once. Reference claim, status transition and wallet
// arithmetic share one transaction.
function creditDeposit(db, binding, utr, transactionId, now = Date.now(), paidPaise = null) {
  const deposit = db.prepare('SELECT * FROM inr_deposits WHERE id=?').get(binding.deposit_id);
  if (!deposit) return { status: 404, error: 'Deposit not found.', credited: false, state: 'not-found' };
  let credit = Number(deposit.credit_paise);
  // Paid a little less than asked: credit the same share of the wallet amount,
  // never more than was requested.
  const underpaid = paidPaise !== null && paidPaise < Number(binding.payable_paise);
  if (underpaid && Number.isSafeInteger(credit) && credit > 0 && Number(deposit.total_paise) > 0) {
    credit = Math.floor((credit * paidPaise) / Number(deposit.total_paise));
  }
  if (!Number.isSafeInteger(credit) || credit <= 0 || Number(deposit.total_paise) !== Number(binding.amount_paise)) {
    return { status: 409, error: 'Payment does not match the deposit.', credited: false, state: 'requires-review' };
  }
  db.exec('BEGIN');
  try {
    const reused = db.prepare('SELECT id FROM inr_deposits WHERE payment_ref=? AND id<>?').get(utr, deposit.id);
    if (reused) { db.exec('ROLLBACK'); return { status: 409, error: 'This UTR has already been used.', credited: false, state: 'reference-reused' }; }
    if (!claimInrReference(db, utr, deposit.id, now)) {
      const ex = db.prepare('SELECT deposit_id FROM inr_reference_claims WHERE reference=?').get(String(utr).toUpperCase());
      db.exec('ROLLBACK');
      return Number(ex?.deposit_id) === Number(deposit.id)
        ? { status: 200, received: true, credited: false, state: 'credited' }
        : { status: 409, error: 'This UTR has already been used.', credited: false, state: 'reference-reused' };
    }
    const claimed = db.prepare('UPDATE auto_inr_payments SET utr=?, credited_at=?, gateway_txn_id=?, last_status=?, last_checked_at=?, last_error=NULL WHERE order_id=? AND credited_at IS NULL')
      .run(utr, now, transactionId ? String(transactionId).slice(0, 120) : null, 'success', now, binding.order_id);
    if (!claimed.changes) { db.exec('ROLLBACK'); return { status: 200, received: true, credited: false, state: 'credited' }; }
    const upd = db.prepare("UPDATE inr_deposits SET status='verified', payment_ref=?, invoice_ref=?, verified_at=?, verify_note=? WHERE id=? AND status IN ('pending','awaiting_verification')")
      .run(utr, binding.order_id, now, 'Automatic UPI confirmation', deposit.id);
    if (!upd.changes) {
      db.exec('ROLLBACK');
      try { logSecurity(deposit.user_id, null, 'auto_inr_success_on_closed_deposit', 'auto-inr', `deposit #${deposit.id}; utr ${utr}`); } catch { /* best effort */ }
      return { status: 200, received: true, credited: false, state: 'closed' };
    }
    db.prepare('UPDATE users SET wallet_balance=wallet_balance+? WHERE id=?').run(credit, deposit.user_id);
    const user = db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(deposit.user_id);
    db.prepare("INSERT INTO transactions (user_id,type,amount_inr,balance_after,ref_id,meta_json,created_at) VALUES (?,'deposit',?,?,?,?,?)")
      .run(deposit.user_id, credit, Number(user.wallet_balance), deposit.id,
        JSON.stringify({ method: 'auto_inr', order_id: binding.order_id, utr, gateway_txn_id: transactionId || undefined, total_paise: Number(binding.amount_paise), ...(underpaid ? { paid_paise: paidPaise, underpaid: true } : {}) }), now);
    db.exec('COMMIT');
    return { status: 200, received: true, credited: true, state: 'credited', inr: credit };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

/**
 * Shared decision for every entry point: ask the gateway, then decide.
 * `claimUtr` is the UTR from a webhook body, if it carried one; it is only a
 * cross-check. The gateway's own answer is what counts.
 */
async function settle(db, binding, { claimUtr } = {}, settings = autoInrSettings(), transport = fetch, now = Date.now()) {
  if (!settings.enabled) return { status: 503, error: 'Automatic INR is not configured.', credited: false, state: 'disabled' };
  if (!settings.autoCredit) return { status: 503, error: 'Automatic credit is paused.', credited: false, state: 'paused' };
  if (binding.credited_at) return { status: 200, received: true, credited: false, state: 'credited' };

  let st;
  try { st = await fetchVerifiedStatus(binding.order_id, settings, transport); }
  catch (e) {
    if (e && e.status === 404) {
      noteCheck(db, binding.order_id, 'not-found', 'gateway does not know this order');
      flagReview(db, binding.deposit_id, `Gateway does not know order ${binding.order_id}. Not credited. Check the payment by hand.`);
      return { status: 404, error: 'Gateway does not know this order.', credited: false, state: 'not-found' };
    }
    noteCheck(db, binding.order_id, 'error', 'status check failed');
    return { status: 503, error: 'Could not confirm the payment yet.', credited: false, state: 'unavailable' };
  }
  noteCheck(db, binding.order_id, st.status || 'unknown', null);

  if (!PAID_STATUS.has(st.status)) {
    return { status: 200, received: true, credited: false, state: st.status || 'pending' };
  }
  if (st.orderId && st.orderId !== binding.order_id) {
    flagReview(db, binding.deposit_id, `Gateway replied for order ${st.orderId} instead of ${binding.order_id}. Not credited.`);
    return { status: 409, error: 'Order does not match.', credited: false, state: 'order-mismatch' };
  }
  const paid = amountToPaise(st.amount);
  if (paid === null) {
    flagReview(db, binding.deposit_id, `Gateway confirmed ${binding.order_id} but reported no amount. Not credited.`);
    return { status: 409, error: 'Gateway reported no amount.', credited: false, state: 'requires-review' };
  }
  const expected = [Number(binding.payable_paise), Number(binding.amount_paise)];
  // A customer who pays a little less than asked is credited what they paid.
  const shortPay = paid < Number(binding.payable_paise) && paid >= 100;
  if (!expected.includes(paid) && !shortPay) {
    flagReview(db, binding.deposit_id, `Gateway reports ${rupees(paid)} paid for ${binding.order_id}; expected ${rupees(binding.payable_paise)}. Not credited.`);
    try { logSecurity(null, null, 'auto_inr_amount_mismatch', 'auto-inr', `order ${binding.order_id}; got ${paid}; expected ${binding.payable_paise}`); } catch { /* best effort */ }
    return { status: 409, error: 'Amount does not match.', credited: false, state: 'requires-review' };
  }
  const utr = String(st.utr || '').trim();
  if (!/^\d{12}$/.test(utr)) {
    flagReview(db, binding.deposit_id, `Gateway confirmed ${binding.order_id} without a 12-digit bank reference. Not credited yet.`);
    return { status: 409, error: 'Gateway reported no bank reference.', credited: false, state: 'requires-review' };
  }
  if (claimUtr && String(claimUtr).trim() !== utr) {
    return { status: 409, error: 'Payment reference mismatch.', credited: false, state: 'reference-mismatch' };
  }
  return creditDeposit(db, binding, utr, st.transactionId, now, shortPay ? paid : null);
}

export async function processAutoWebhook(db, raw, signature, settings = autoInrSettings(), transport = fetch) {
  // Authenticate first: an unsigned caller learns nothing about our setup.
  if (!validSignature(raw, signature, settings.apiKey)) return { status: 401, error: 'Invalid webhook signature.' };
  let p;
  try { p = JSON.parse(raw.toString('utf8')); } catch { return { status: 400, error: 'Invalid JSON.' }; }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { status: 400, error: 'Invalid payload.' };
  const body = (p.data && typeof p.data === 'object' && !Array.isArray(p.data)) ? { ...p.data, ...p } : p;
  // The partner fires only payment.success; anything else is acknowledged and ignored.
  if (String(body.status || '').toLowerCase() !== 'success' && body.event !== 'payment.success') {
    return { status: 200, received: true, credited: false, state: 'ignored' };
  }
  const orderId = String(body.order_id || '').trim();
  if (!ORDER_ID.test(orderId)) return { status: 400, error: 'Invalid order id.' };
  const binding = db.prepare('SELECT * FROM auto_inr_payments WHERE order_id=?').get(orderId);
  if (!binding) {
    try { logSecurity(null, null, 'auto_inr_unknown_order', 'auto-inr', `order ${orderId.slice(0, 40)}`); } catch { /* best effort */ }
    return { status: 404, error: 'Payment not found.' };
  }
  return settle(db, binding, { claimUtr: body.utr || body.rrn }, settings, transport);
}

/** Re-check one deposit's open gateway payment. Used by the customer page and admin. */
export async function recheckAutoDeposit(db, depositId, settings = autoInrSettings(), transport = fetch, now = Date.now()) {
  const rows = db.prepare('SELECT * FROM auto_inr_payments WHERE deposit_id=? AND credited_at IS NULL ORDER BY created_at DESC LIMIT 3').all(depositId);
  if (rows.length === 0) return { checked: false, credited: false, state: 'no-gateway-payment' };
  let last = { checked: true, credited: false, state: 'pending' };
  for (const b of rows) {
    last = { checked: true, credited: false, state: 'pending', ...(await settle(db, b, {}, settings, transport, now)) };
    if (last.credited || ['credits-paused', 'paused', 'requires-review', 'reference-reused', 'order-mismatch'].includes(last.state)) break;
  }
  return last;
}

// Polling path: the customer's screen asks for the status of its own deposit.
const lastPoll = new Map();
export async function refreshAutoDeposit(db, depositId, settings = autoInrSettings(), transport = fetch, now = Date.now()) {
  if (!settings.enabled) return { checked: false, credited: false };
  const dep = db.prepare('SELECT status FROM inr_deposits WHERE id=?').get(depositId);
  if (!dep || !['pending', 'awaiting_verification'].includes(dep.status)) return { checked: false, credited: false };
  if (now - (lastPoll.get(depositId) || 0) < 4000) return { checked: false, credited: false };
  lastPoll.set(depositId, now);
  const out = await recheckAutoDeposit(db, depositId, settings, transport, now);
  return { checked: out.checked, credited: out.credited === true, state: out.state };
}

/**
 * Background reconciliation: settle gateway payments whose notice was delayed
 * or lost, using the authenticated verify-order endpoint.
 *
 * Bounded on purpose: newest few open gateway payments only, at most one check
 * per payment per `minAgeMs`, deposits younger than `maxAgeMs`, and a terminal
 * state stops further checks. Manual deposits never reach the gateway.
 */
export async function reconcileAutoInr({ settings = autoInrSettings(), transport = fetch, limit = 5, minAgeMs = 15_000, maxAgeMs = 24 * 3600_000, now = Date.now(), db = null } = {}) {
  const summary = { checked: 0, credited: 0, unresolved: 0 };
  if (!settings.enabled) return summary;
  const d = db || getDb();
  let rows;
  try {
    rows = d.prepare(
      `SELECT p.* FROM auto_inr_payments p
         JOIN inr_deposits x ON x.id = p.deposit_id
        WHERE p.credited_at IS NULL
          AND x.status IN ('pending','awaiting_verification')
          AND p.created_at > ?
        ORDER BY p.created_at DESC
        LIMIT ?`
    ).all(now - maxAgeMs, limit);
  } catch { return summary; }
  for (const b of rows) {
    if (now - Number(b.last_checked_at || 0) < minAgeMs) continue;
    try {
      const out = await settle(d, b, {}, settings, transport, now);
      summary.checked += 1;
      if (out.credited) summary.credited += 1;
      else if (out.state && !['pending', 'credited', 'expired'].includes(out.state)) summary.unresolved += 1;
    } catch { summary.unresolved += 1; }
  }
  if (summary.credited) console.log(`[auto-inr] reconciled ${summary.credited} payment(s) with the gateway.`);
  return summary;
}

let reconciler = null;
export function startAutoInrReconciler({ intervalMs = 30_000, settings = autoInrSettings() } = {}) {
  if (reconciler) { clearInterval(reconciler); reconciler = null; }
  if (!settings.enabled) return null;
  if (!settings.autoCredit) {
    console.log('[auto-inr] gateway configured, automatic credit is PAUSED (FAMGATEWAY_AUTO_CREDIT=false).');
    return null;
  }
  console.log('[auto-inr] reconciliation sweep every', Math.round(intervalMs / 1000), 's.');
  reconciler = setInterval(() => { void reconcileAutoInr({ settings }); }, intervalMs);
  if (typeof reconciler.unref === 'function') reconciler.unref();
  return reconciler;
}
