import { claimInrReference, INR_REFERENCE_CLAIM_SCHEMA } from './inrReferenceClaims.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { logSecurity } from '../middleware/auth.js';

export function youpiSettings() {
  return {
    enabled: process.env.YOUPI_ENABLED === 'true',
    autoCredit: process.env.YOUPI_AUTO_CREDIT === 'true',
    apiUrl: process.env.YOUPI_API_URL || 'http://127.0.0.1:6100',
    publicUrl: process.env.YOUPI_PUBLIC_URL || 'https://instasmm.store',
    merchantId: process.env.YOUPI_MERCHANT_ID || '',
    secret: process.env.YOUPI_WEBHOOK_SECRET || '',
  };
}

export function validYoupiSignature(raw, signature, secret) {
  if (!secret || !Buffer.isBuffer(raw) || typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

export function youpiAmountPaise(amount) {
  if (typeof amount !== 'string' || !/^\d{1,12}(\.\d{1,2})?$/.test(amount)) return null;
  const [whole, fraction = ''] = amount.split('.');
  const paise = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(paise) && paise > 0 ? paise : null;
}

export function initializeYoupi(db) {
  db.exec(INR_REFERENCE_CLAIM_SCHEMA);
  db.exec(`CREATE TABLE IF NOT EXISTS youpi_payments (
    deposit_id BIGINT PRIMARY KEY REFERENCES inr_deposits(id),
    order_id TEXT NOT NULL UNIQUE,
    payment_id TEXT NOT NULL UNIQUE,
    checkout_url TEXT NOT NULL,
    utr TEXT UNIQUE,
    credited_at BIGINT
  )`);
}

export async function createYoupiPayment(db, deposit, settings = youpiSettings(), transport = fetch) {
  if (!settings.enabled || !settings.merchantId || !settings.secret) throw new Error('YouPI is not configured.');
  const existing = db.prepare('SELECT * FROM youpi_payments WHERE deposit_id=?').get(deposit.id);
  if (existing) return existing;
  const amount = (Number(deposit.total_paise) / 100).toFixed(2);
  const response = await transport(new URL('/api/v1/payments', settings.apiUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Merchant-Id': settings.merchantId, 'Idempotency-Key': deposit.order_id },
    body: JSON.stringify({ orderId: deposit.order_id, amount, currency: 'INR', returnUrl: settings.publicUrl }),
    redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('YouPI checkout is unavailable. Please retry later.');
  const payment = await response.json();
  if (payment.orderId !== deposit.order_id || youpiAmountPaise(payment.amount) !== Number(deposit.total_paise) || typeof payment.paymentId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(payment.paymentId)) throw new Error('YouPI returned inconsistent payment details.');
  const checkout = new URL(`/checkout/${payment.paymentId}`, settings.publicUrl).href;
  db.prepare('INSERT INTO youpi_payments (deposit_id,order_id,payment_id,checkout_url) VALUES (?,?,?,?) ON CONFLICT (deposit_id) DO NOTHING').run(deposit.id, deposit.order_id, payment.paymentId, checkout);
  return db.prepare('SELECT * FROM youpi_payments WHERE deposit_id=?').get(deposit.id);
}

export function processYoupiWebhook(db, raw, signature, settings = youpiSettings()) {
  // Authenticate first: an unsigned caller learns nothing about whether YouPI is set up.
  if (!validYoupiSignature(raw, signature, settings.secret)) return { status: 401, error: 'Invalid webhook signature.' };
  if (!settings.enabled) return { status: 503, error: 'YouPI is not configured.' };
  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); } catch { return { status: 400, error: 'Invalid JSON.' }; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { status: 400, error: 'Invalid payload.' };
  if (payload.event !== 'SUCCESS') return { status: 200, received: true, credited: false };
  if (typeof payload.orderId !== 'string' || typeof payload.paymentId !== 'string' || payload.orderId.length > 120 || payload.paymentId.length > 100) return { status: 400, error: 'Invalid payment identifiers.' };
  if (payload.method !== 'UPI' || payload.currency !== 'INR' || typeof payload.utr !== 'string' || !/^\d{12}$/.test(payload.utr)) return { status: 400, error: 'Expected an INR UPI payment with a valid UTR.' };
  const amount = youpiAmountPaise(payload.amount);
  if (!amount || !Number.isSafeInteger(payload.amountPaise) || amount !== payload.amountPaise) return { status: 400, error: 'Invalid payment amount.' };
  const binding = db.prepare('SELECT * FROM youpi_payments WHERE order_id=? AND payment_id=?').get(payload.orderId, payload.paymentId);
  if (!binding) return { status: 404, error: 'Payment not found.' };
  const deposit = db.prepare('SELECT * FROM inr_deposits WHERE id=?').get(binding.deposit_id);
  if (!deposit || Number(deposit.total_paise) !== amount || deposit.order_id !== payload.orderId) return { status: 409, error: 'Payment does not match the deposit.' };
  if(!Number.isSafeInteger(Number(deposit.credit_paise))||Number(deposit.credit_paise)<=0)return {status:409,error:'Invalid stored wallet credit amount.'};
  if (!settings.autoCredit) return { status: 503, error: 'Automatic credit is awaiting operator setup.' };
  db.exec('BEGIN');
  try {
    const now = Date.now();
    const reused = db.prepare('SELECT id FROM inr_deposits WHERE payment_ref=? AND id<>?').get(payload.utr, deposit.id);
    if (reused) { db.exec('ROLLBACK'); return { status: 409, error: 'This UTR has already been used.' }; }
    if (!claimInrReference(db,payload.utr,deposit.id,now)) {
      const existing=db.prepare('SELECT deposit_id FROM inr_reference_claims WHERE reference=?').get(payload.utr);
      db.exec('ROLLBACK');
      return Number(existing?.deposit_id)===Number(deposit.id) ? {status:200,received:true,credited:false} : {status:409,error:'This UTR has already been used.'};
    }
    const claimed = db.prepare('UPDATE youpi_payments SET utr=?, credited_at=? WHERE deposit_id=? AND credited_at IS NULL').run(payload.utr, now, deposit.id);
    if (!claimed.changes) {
      db.exec('ROLLBACK');
      try { logSecurity(deposit.user_id, null, 'youpi_duplicate_success', 'youpi', `deposit #${deposit.id}; utr ${payload.utr}`); } catch { /* best effort */ }
      return { status: 200, received: true, credited: false };
    }
    const updated = db.prepare("UPDATE inr_deposits SET status='verified', payment_ref=?, invoice_ref=?, verified_at=?, verify_note=? WHERE id=? AND status IN ('pending','awaiting_verification')").run(payload.utr, payload.paymentId, now, 'YouPI signed UPI webhook', deposit.id);
    if (!updated.changes) {
      db.exec('ROLLBACK');
      // A signed success for a deposit that is already closed (e.g. denied as timed out).
      // The money was collected but not credited: record it for the operator. 200 stops retries.
      try { logSecurity(deposit.user_id, null, 'youpi_success_on_closed_deposit', 'youpi', `deposit #${deposit.id}; utr ${payload.utr}`); } catch { /* logging must not change the reply */ }
      return { status: 200, received: true, credited: false };
    }
    const credit = Number(deposit.credit_paise);
    db.prepare('UPDATE users SET wallet_balance=wallet_balance+? WHERE id=?').run(credit, deposit.user_id);
    const user = db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(deposit.user_id);
    db.prepare("INSERT INTO transactions (user_id,type,amount_inr,balance_after,ref_id,meta_json,created_at) VALUES (?,'deposit',?,?,?,?,?)").run(deposit.user_id, credit, Number(user.wallet_balance), deposit.id, JSON.stringify({ method: 'youpi', order_id: payload.orderId, payment_id: payload.paymentId, utr: payload.utr, total_paise: amount }), now);
    db.exec('COMMIT');
    return { status: 200, received: true, credited: true };
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
