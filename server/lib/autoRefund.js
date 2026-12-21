// ---------------------------------------------------------------------------
// Automatic refund when the SUPPLIER cancels an order.
//
// Money rules (the same as every other refund path):
//   - The status change and the refund are one transaction. Only the caller that
//     moves the order into CANCELED may credit the wallet, so a repeated or
//     concurrent sync can never refund twice.
//   - The credit is capped by what the customer actually paid (the checkout
//     debit), minus anything already refunded for this order.
//   - No admin approval is needed. The ledger row says who did it, and the
//     customer is told in the notification.
// ---------------------------------------------------------------------------
import { refundableAfterPaid } from './orderRefund.js';

// Applies a verified supplier status update that cancels the order, and refunds
// what the customer paid in the same transaction.
//   set: { status, startCount, remains, charge, currency, fxStore, updatedAt }
// Returns { applied: false } when another update already moved the order, or
// { applied: true, refund_paise, wallet_balance_paise }.
export function applySupplierCanceled({ db, order, set }) {
  // Nothing to do when the caller already sees this status: no write, no refund.
  if (String(set.status) === String(order.status)) return { applied: false, refund_paise: 0 };
  db.exec('BEGIN');
  try {
    // Claim the exact status we read. A concurrent cancel or sync changes 0 rows here.
    const claim = db.prepare(
      `UPDATE orders SET status=?, start_count=?, remains=?, provider_charge=?, provider_currency=?,
              provider_fx_rate=?, updated_at=? WHERE id=? AND status=?`
    ).run(set.status, set.startCount, set.remains, set.charge, set.currency, set.fxStore,
      set.updatedAt, order.id, order.status);
    if (Number(claim.changes) !== 1) {
      db.exec('ROLLBACK');
      return { applied: false, refund_paise: 0 };
    }

    const refund = refundableAfterPaid(db, order);
    if (!(refund > 0)) {
      db.exec('COMMIT');
      return { applied: true, refund_paise: 0, wallet_balance_paise: null };
    }

    db.prepare(
      `UPDATE users SET wallet_balance = wallet_balance + ?,
              total_spent_inr = CASE WHEN total_spent_inr >= ? THEN total_spent_inr - ? ELSE 0 END
        WHERE id=?`
    ).run(refund, refund, refund, order.user_id);
    const balance = Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(order.user_id).wallet_balance);
    db.prepare(
      `INSERT INTO transactions (user_id, type, amount_inr, balance_after, ref_id, meta_json, created_at)
       VALUES (?, 'refund', ?, ?, ?, ?, ?)`
    ).run(order.user_id, refund, balance, order.id, JSON.stringify({
      order: order.order_ref,
      reason: 'supplier_canceled',
    }), set.updatedAt);
    db.exec('COMMIT');
    return { applied: true, refund_paise: refund, wallet_balance_paise: balance };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* no transaction open */ }
    throw e;
  }
}
