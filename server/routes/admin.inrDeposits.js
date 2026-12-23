import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAdmin, logSecurity, clientIp } from '../middleware/auth.js';
import { verifyInrDeposit, denyInrDeposit, toClientView, recordDifferentAmount } from '../lib/inrDeposits.js';
import { syncInrAlertAfterWeb } from '../lib/discordInteractions.js';
import { fmtInr } from '../lib/money.js';
import { config } from '../config.js';
import { fmtIST } from '../lib/ist.js';
import { receivingUpiId } from '../lib/receivingUpi.js';
import { autoPaymentFor, recheckAutoDeposit } from '../lib/autoInr.js';
import { ah, sendErr } from './_helpers.js';

const r = Router();
r.use(requireAdmin);

// GET /api/admin/deposits/inr — every INR deposit request, newest first.
r.get('/', (req, res) => {
  const rows = getDb().prepare(
    `SELECT d.*, u.email FROM inr_deposits d JOIN users u ON u.id=d.user_id ORDER BY d.created_at DESC LIMIT 300`
  ).all();
  const db = getDb();
  return res.json({
    deposits: rows.map((d) => ({
      ...toClientView(d), email: d.email, verify_note: d.verify_note,
      verified_by: d.verified_by, created_ist: fmtIST(d.created_at),
      auto: gatewayInfo(db, d.id),
    })),
  });
});

// GET /api/admin/deposits/inr/:id — full detail with the account email.
r.get('/:id', (req, res) => {
  const d = getDb().prepare(
    `SELECT d.*, u.email, u.name AS user_name FROM inr_deposits d JOIN users u ON u.id=d.user_id WHERE d.id=?`
  ).get(req.params.id);
  if (!d) return sendErr(res, 404, 'Deposit not found.');
  return res.json({
    deposit: {
      ...toClientView(d), email: d.email, user_name: d.user_name,
      verify_note: d.verify_note, verified_by: d.verified_by, created_ist: fmtIST(d.created_at),
      auto: gatewayInfo(getDb(), d.id),
    },
  });
});

// The gateway side of one deposit, for the admin table and modal.
// Read-only: it reports what the gateway row holds, it never changes money.
function gatewayInfo(db, depositId) {
  const p = autoPaymentFor(db, depositId);
  if (!p) return null;
  return {
    order_id: p.order_id,
    utr: p.utr || null,
    transaction_id: p.gateway_txn_id || null,
    paid_paise: Number(p.payable_paise),
    credited_at: p.credited_at ? Number(p.credited_at) : null,
    last_status: p.last_status || null,
    last_checked_at: p.last_checked_at ? Number(p.last_checked_at) : null,
    last_error: p.last_error || null,
    checked_ist: p.last_checked_at ? fmtIST(Number(p.last_checked_at)) : null,
  };
}

// POST /api/admin/deposits/inr/:id/recheck — ask FamGateway again about this
// deposit's payment (authenticated verify-order call). It cannot credit an
// unverified payment and cannot change a status by hand: the gateway's answer
// alone decides, exactly as the automatic path does.
r.post('/:id/recheck', ah(async (req, res) => {
  const row = getDb().prepare('SELECT id, status FROM inr_deposits WHERE id=?').get(req.params.id);
  if (!row) return sendErr(res, 404, 'Deposit not found.');
  if (['verified', 'denied'].includes(row.status)) {
    return sendErr(res, 409, 'This deposit is already decided. Nothing was changed.');
  }
  const out = await recheckAutoDeposit(getDb(), row.id);
  if (out.credited) {
    logSecurity(req.user.id, req.user.email, 'auto_inr_recheck_credited', clientIp(req),
      `admin; inr deposit #${row.id}; gateway confirmed; wallet credited`);
  }
  return res.json({
    state: out.state || 'unknown',
    credited: out.credited === true,
    deposit: { ...toClientView(getDb().prepare('SELECT * FROM inr_deposits WHERE id=?').get(row.id)), auto: gatewayInfo(getDb(), row.id) },
  });
}));

// POST /api/admin/deposits/inr/:id/verify — MANUAL verification of the
// ACTUAL payment (against the VCGetaway dashboard / UPI confirmation).
// The admin must state what was verified — the reason is recorded in
// the audit trail and the security log. Credits the wallet the CREDIT
// amount (never the surcharge-inclusive total), exactly once,
// atomically with the ledger entry.
r.post('/:id/verify', ah(async (req, res) => {
  const reason = String(req.body?.reason || '').trim();
  if (reason.length < 3) {
    return sendErr(res, 400, 'A reason is required to verify a deposit (audit trail).');
  }
  const paymentRef = String(req.body?.payment_ref || '').trim().slice(0, 200) || null;
  const invoiceRef = String(req.body?.invoice_ref || '').trim().slice(0, 200) || null;
  const out = verifyInrDeposit({
    adminId: req.user.id, depositId: req.params.id,
    paymentRef, invoiceRef, note: reason.slice(0, 300),
  });
  if (!out.ok) {
    // Every refused credit attempt is recorded, so repeated attempts are visible.
    logSecurity(req.user.id, req.user.email, 'verify_inr_deposit_refused', clientIp(req),
      `admin; refused: ${out.reason}; inr deposit #${req.params.id}`);
    if (out.reason === 'not-found') return sendErr(res, 404, 'Deposit not found.');
    if (out.reason === 'payment-ref-required-or-invalid') {
      return sendErr(res, 400, 'Enter the bank or UPI reference (6–35 letters, digits, - _ or /).');
    }
    if (out.reason === 'payment-ref-already-used') {
      return sendErr(res, 409, 'This payment reference is already used by another verified deposit. Nothing was credited.');
    }
    if (out.reason === 'self-verification-forbidden') {
      return sendErr(res, 403, 'An admin cannot verify their own deposit. Another admin must do it.');
    }
    if (out.reason === 'already-verified' || out.reason === 'already-terminal') {
      return sendErr(res, 409, 'This deposit has already been verified. Nothing was credited again.');
    }
    return sendErr(res, 400, `Cannot verify: ${out.reason}`);
  }
  // Audit trail: the actor, the client address and the stated reason
  // are each recorded in their own column. Unexpected database
  // failures flow to the global error handler (generic 500) — the
  // deposit transaction has already rolled back, and no internal
  // detail is ever returned to the client.
  logSecurity(req.user.id, req.user.email, 'verify_inr_deposit', clientIp(req),
    `admin; reason: ${reason}; inr deposit #${req.params.id}; +${out.inr} INR`);
  syncInrAlertAfterWeb(getDb(), req.params.id, 'approved', {
    upiId: receivingUpiId(), result: `Credited ${fmtInr(out.inr)} to the customer's wallet (website).`,
  });
  return res.json({ ok: true, inr: out.inr });
}));

// POST /api/admin/deposits/inr/:id/deny — verification FAILED (payment
// not received / not matched). No credit, ever. The reason is recorded
// in the audit trail and the security log.
r.post('/:id/deny', ah(async (req, res) => {
  const reason = String(req.body?.reason || '').trim();
  if (reason.length < 3) {
    return sendErr(res, 400, 'A reason is required to deny a deposit (audit trail).');
  }
  const out = denyInrDeposit({ adminId: req.user.id, depositId: req.params.id, reason: reason.slice(0, 300) });
  if (!out.ok) {
    if (out.reason === 'not-found') return sendErr(res, 404, 'Deposit not found.');
    return sendErr(res, 400, `Cannot deny: ${out.reason}`);
  }
  logSecurity(req.user.id, req.user.email, 'deny_inr_deposit', clientIp(req),
    `admin; reason: ${reason}; inr deposit #${req.params.id}`);
  syncInrAlertAfterWeb(getDb(), req.params.id, 'denied', {
    upiId: receivingUpiId(), result: 'Not verified (website). No amount was credited.', note: reason.slice(0, 300),
  });
  return res.json({ ok: true });
}));

// POST /api/admin/deposits/inr/:id/amount — the customer paid a different amount.
// Records what was received and the note. Never credits, never changes the status.
r.post('/:id/amount', ah(async (req, res) => {
  const rupees = Number(String(req.body?.received ?? '').replace(/[₹,\s]/g, ''));
  if (!Number.isFinite(rupees) || rupees <= 0 || rupees > 10000000) {
    return sendErr(res, 400, 'Enter the amount actually received in rupees, for example 480.');
  }
  const note = String(req.body?.note || '').trim();
  if (note.length < 3) return sendErr(res, 400, 'Say what is different (at least 3 characters).');
  const out = recordDifferentAmount({
    depositId: req.params.id, actor: `admin ${req.user.email}`,
    receivedPaise: Math.round(rupees * 100), note,
  });
  if (!out.ok) {
    if (out.reason === 'not-found') return sendErr(res, 404, 'Deposit not found.');
    if (out.reason === 'already-decided') return sendErr(res, 409, 'This deposit is already decided. Nothing changed.');
    return sendErr(res, 400, 'Could not record the amount. Nothing changed.');
  }
  logSecurity(req.user.id, req.user.email, 'inr_amount_mismatch', clientIp(req),
    `admin; inr deposit #${req.params.id}; received ${fmtInr(out.received)}; expected ${fmtInr(out.expected)}`);
  syncInrAlertAfterWeb(getDb(), req.params.id, 'amount', {
    upiId: receivingUpiId(),
    result: `Not credited yet. Received ${fmtInr(out.received)}, expected ${fmtInr(out.expected)}. Decide on the website.`,
    note: out.note,
  });
  return res.json({ ok: true, received: out.received, expected: out.expected });
}));

export default r;
