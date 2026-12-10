// ---------------------------------------------------------------------------
// Manual refund from an order (admin). Two modes:
//   full     — refund everything the customer still has paid for this order
//              (the exact amount debited at checkout, minus earlier refunds).
//   partial  — refund an amount the admin types, up to the same ceiling.
//
// Money rules (same as the rest of the ledger):
//   - One transaction: claim the order, credit the wallet, write the ledger row.
//   - The total refunded for an order can never exceed what was paid for it.
//   - A fully refunded order is marked REFUNDED.
//   - Orders still being placed (SUBMITTING) or unresolved (AMBIGUOUS) and
//     rejected orders (already refunded at rejection) cannot be refunded here.
//   - A refund does NOT cancel the supplier order. Cancel it at the supplier
//     first if it is still running.
// ---------------------------------------------------------------------------
import { assertAdmin, LifecycleError } from './orderLifecycle.js';
import { logSecurity } from '../middleware/auth.js';

const BLOCKED_STATUSES = new Set(['SUBMITTING', 'AMBIGUOUS', 'REJECTED']);

// What the customer paid for this order, from the checkout debit.
export function paidPaiseFor(db, order) {
  const debit = db.prepare(
    `SELECT amount_inr FROM transactions WHERE type='order' AND ref_id=? AND user_id=? LIMIT 1`
  ).get(order.id, order.user_id);
  return debit ? Math.max(0, -Number(debit.amount_inr)) : 0;
}

// Total already refunded for this order, in paise.
export function refundedPaiseFor(db, order) {
  const row = db.prepare(
    `SELECT COALESCE(SUM(amount_inr), 0) AS s FROM transactions WHERE type='refund' AND ref_id=? AND user_id=?`
  ).get(order.id, order.user_id);
  return Math.max(0, Number(row?.s) || 0);
}

// Amount that can still be refunded for an order, in paise. Used by the other refund
// paths too (cancel, supplier refund candidates) so no path can refund past the price.
export function refundableAfterPaid(db, order) {
  return Math.max(0, paidPaiseFor(db, order) - refundedPaiseFor(db, order));
}

export function refundOrderManually({ db, admin, orderId, mode, amountPaise, reason, now = Date.now() }) {
  assertAdmin(admin);
  if (mode !== 'full' && mode !== 'partial') throw new LifecycleError('BAD_MODE', 'Choose a full or a partial refund.');
  const note = String(reason || '').trim();
  if (note.length < 3 || note.length > 200) throw new LifecycleError('BAD_REASON', 'Enter a reason (3 to 200 characters).');

  db.exec('BEGIN');
  try {
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
    if (!order) throw new LifecycleError('NOT_FOUND', 'Order not found.');
    if (BLOCKED_STATUSES.has(order.status)) {
      throw new LifecycleError('BAD_STATUS', `This order is ${order.status}. Resolve it first, then refund it.`);
    }
    const paid = paidPaiseFor(db, order);
    if (!(paid > 0)) throw new LifecycleError('NO_DEBIT', 'No payment was found for this order, so there is nothing to refund.');
    const refunded = refundedPaiseFor(db, order);
    const refundable = Math.max(0, paid - refunded);
    if (refundable <= 0) throw new LifecycleError('ALREADY_REFUNDED', 'This order has already been refunded in full.');

    let amount;
    if (mode === 'full') {
      amount = refundable;
    } else {
      amount = Number(amountPaise);
      if (!Number.isSafeInteger(amount) || amount <= 0) throw new LifecycleError('BAD_AMOUNT', 'Enter a partial amount above zero.');
      if (amount > refundable) {
        throw new LifecycleError('AMOUNT_TOO_HIGH', `A partial refund can be at most ₹${(refundable / 100).toFixed(2)} for this order.`);
      }
    }
    const fullyRefunded = refunded + amount >= paid;
    const nextStatus = fullyRefunded ? 'REFUNDED' : order.status;

    // Claim the order at the status we read. A concurrent sync or cancel changes 0 rows here.
    const claim = db.prepare('UPDATE orders SET status=?, updated_at=? WHERE id=? AND status=?')
      .run(nextStatus, now, orderId, order.status);
    if (Number(claim.changes) !== 1) throw new LifecycleError('CHANGED', 'The order changed while you were refunding. Reload and try again.');

    db.prepare(
      'UPDATE users SET wallet_balance = wallet_balance + ?, total_spent_inr = CASE WHEN total_spent_inr >= ? THEN total_spent_inr - ? ELSE 0 END WHERE id=?'
    ).run(amount, amount, amount, order.user_id);
    const balance = Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(order.user_id).wallet_balance);
    db.prepare(
      `INSERT INTO transactions (user_id, type, amount_inr, balance_after, ref_id, meta_json, created_at)
       VALUES (?, 'refund', ?, ?, ?, ?, ?)`
    ).run(order.user_id, amount, balance, orderId, JSON.stringify({
      order: order.order_ref,
      reason: mode === 'full' ? 'admin_full_refund' : 'admin_partial_refund',
    }), now);
    db.exec('COMMIT');

    // The admin's own note stays in the admin audit log, not the customer's ledger.
    logSecurity(admin.id, admin.email, 'order_refund_manual', 'admin', JSON.stringify({
      order_ref: order.order_ref, order_id: orderId, mode, amount_paise: amount,
      paid_paise: paid, refunded_before_paise: refunded, status_before: order.status,
      status_after: nextStatus, note,
    }));
    return {
      ok: true,
      order_ref: order.order_ref,
      mode,
      refunded_paise: amount,
      refunded_total_paise: refunded + amount,
      paid_paise: paid,
      status: nextStatus,
      wallet_balance_paise: balance,
    };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* no transaction open */ }
    throw e;
  }
}
