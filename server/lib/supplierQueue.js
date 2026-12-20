// ---------------------------------------------------------------------------
// SUPPLIER QUEUE — orders the supplier could not fund yet.
//
// When a supplier refuses an order ONLY because its balance is too low, the
// customer is not told and not refunded. The order stays Pending (the customer's
// payment stays reserved), it is parked here, and a worker resubmits it once the
// supplier has been topped up. Nothing customer-facing names the supplier or its
// balance. Admins see the queue (with a fixed category, never supplier text).
//
// Order status moves: PENDING (queued) → SUBMITTING (one attempt in flight)
// → PENDING again if still unfunded, or accepted / refunded / held like any order.
// ---------------------------------------------------------------------------
import { settleAccepted, settleRejected, markAmbiguous, classifyProviderFailure, alertAdmin, assertAdmin } from './orderLifecycle.js';
import { createAdapter } from './provider.js';

const MIN = 60_000;
// Retry gaps while the supplier stays unfunded: 1, 2, 5, 10, then 15 minutes. A top-up is
// noticed sooner than that: see wakeFundedProviders.
const BACKOFF = [1, 2, 5, 10, 15].map((m) => m * MIN);
export const QUEUE_BATCH = 5;

export function nextAttemptAt(attempts, now) {
  const i = Math.min(Math.max(attempts, 1) - 1, BACKOFF.length - 1);
  return now + BACKOFF[i];
}

// Called inside the placement flow when the supplier reports insufficient funds.
// Moves the order SUBMITTING → PENDING and parks it, in one transaction.
export function queueOrderForSupplier(db, { orderId, providerId, providerServiceId, link, quantity, extras = {}, reason = 'insufficient_supplier_funds', now = Date.now() }) {
  db.exec('BEGIN');
  try {
    const moved = db.prepare(`UPDATE orders SET status='PENDING', updated_at=? WHERE id=? AND status='SUBMITTING'`).run(now, orderId);
    if (moved.changes !== 1) throw new Error('Order is not ready to queue.');
    db.prepare(
      `INSERT INTO supplier_queue (order_id, provider_id, provider_service_id, link, quantity, extras_json,
         status, attempts, next_attempt_at, last_error, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(orderId, providerId, String(providerServiceId), String(link), Number(quantity),
      JSON.stringify(extras || {}), 'waiting', 0, now, reason, now, now);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* none open */ }
    throw e;
  }
}

let running = false;

// Waiting orders of one supplier become due right now. Returns how many.
export function wakeProviderQueue(db, providerId, now = Date.now()) {
  return db.prepare(`UPDATE supplier_queue SET next_attempt_at=?, updated_at=? WHERE provider_id=? AND status='waiting' AND next_attempt_at > ?`)
    .run(now, now, providerId, now).changes;
}

// Looks at the balance of every supplier that has waiting orders (at most once a minute each)
// and, when it is above zero again, makes those orders due immediately. This is what removes the
// "add funds, then press Refresh" step: the next ticker pass resubmits them.
const lastBalanceCheck = new Map();
export const BALANCE_CHECK_MS = 60_000;
export async function wakeFundedProviders({ db, now = Date.now(), adapterFor = createAdapter } = {}) {
  const rows = db.prepare(`SELECT DISTINCT provider_id FROM supplier_queue WHERE status='waiting' AND last_error='insufficient_supplier_funds' AND next_attempt_at > ?`).all(now);
  let woken = 0;
  for (const { provider_id: pid } of rows) {
    if (now - (lastBalanceCheck.get(pid) || 0) < BALANCE_CHECK_MS) continue;
    lastBalanceCheck.set(pid, now);
    try {
      const provider = db.prepare('SELECT * FROM providers WHERE id=? AND active=1').get(pid);
      if (!provider) continue;
      const out = await adapterFor(provider.adapter, provider).balance();
      const balance = Number(out?.balance ?? out);
      if (Number.isFinite(balance) && balance > 0) woken += wakeProviderQueue(db, pid, now);
    } catch { /* supplier unreachable: the normal backoff continues */ }
  }
  return woken;
}

// One pass over the due queue. Each order gets at most one supplier attempt per
// pass, and a claim guards against two passes (or an admin action) acting at once.
export async function processSupplierQueue({ db, now = Date.now(), adapterFor = createAdapter, limit = QUEUE_BATCH } = {}) {
  if (running) return { skipped: true };
  running = true;
  const report = { attempted: 0, done: 0, waiting: 0, failed: 0, held: 0 };
  try {
    await wakeFundedProviders({ db, now, adapterFor });
    const due = db.prepare(
      `SELECT * FROM supplier_queue WHERE status='waiting' AND next_attempt_at <= ?
       ORDER BY next_attempt_at ASC, order_id ASC LIMIT ?`
    ).all(now, limit);

    for (const row of due) {
      const claim = db.prepare(
        `UPDATE supplier_queue SET status='submitting', attempts=attempts+1, updated_at=? WHERE order_id=? AND status='waiting'`
      ).run(now, row.order_id);
      if (claim.changes !== 1) continue;
      report.attempted++;

      const moved = db.prepare(
        `UPDATE orders SET status='SUBMITTING', updated_at=? WHERE id=? AND status='PENDING' AND provider_order_id IS NULL`
      ).run(now, row.order_id);
      if (moved.changes !== 1) {
        // The order was cancelled or changed elsewhere: leave it alone.
        db.prepare(`UPDATE supplier_queue SET status='cancelled', updated_at=? WHERE order_id=?`).run(now, row.order_id);
        continue;
      }

      const provider = db.prepare('SELECT * FROM providers WHERE id=?').get(row.provider_id);
      let routed;
      try {
        const adapter = adapterFor(provider.adapter, provider);
        routed = await adapter.placeOrder({
          service: row.provider_service_id,
          link: row.link,
          quantity: row.quantity,
          extras: JSON.parse(row.extras_json || '{}'),
        });
      } catch (e) {
        const { kind, category } = classifyProviderFailure(e);
        if (kind === 'retry' || (kind === 'rejected' && category === 'insufficient_supplier_funds')) {
          // Still unfunded (or still rate-limited): back to the queue. The customer's order stays Pending.
          db.prepare(`UPDATE orders SET status='PENDING', updated_at=? WHERE id=? AND status='SUBMITTING'`).run(now, row.order_id);
          db.prepare(
            `UPDATE supplier_queue SET status='waiting', next_attempt_at=?, last_error=?, updated_at=? WHERE order_id=?`
          ).run(nextAttemptAt(row.attempts + 1, now), kind === 'retry' ? 'rate_limited' : 'insufficient_supplier_funds', now, row.order_id);
          report.waiting++;
          continue;
        }
        if (kind === 'rejected') {
          // A real refusal for another reason: refund exactly once, as for any order.
          settleRejected({ db, orderId: row.order_id, reason: category, now });
          db.prepare(`UPDATE supplier_queue SET status='failed', last_error=?, updated_at=? WHERE order_id=?`).run(category, now, row.order_id);
          report.failed++;
          continue;
        }
        // Outcome unknown: held for admin reconciliation, never refunded or retried.
        markAmbiguous(db, row.order_id, now);
        db.prepare(`UPDATE supplier_queue SET status='held', last_error=?, updated_at=? WHERE order_id=?`).run(category, now, row.order_id);
        alertAdmin('supplier_order_ambiguous', { providerId: provider.id, providerName: provider.name, orderRef: String(row.order_id), category });
        report.held++;
        continue;
      }

      const providerOrderId = routed && routed.id ? String(routed.id) : '';
      const settled = providerOrderId
        ? settleAccepted({
          db, orderId: row.order_id, providerOrderId, initialStatus: 'PENDING',
          charge: Number(routed.charge), currency: routed.currency || provider.currency || null, now,
        })
        : { ok: false, category: 'no_reference' };
      if (!settled.ok) {
        markAmbiguous(db, row.order_id, now);
        db.prepare(`UPDATE supplier_queue SET status='held', last_error=?, updated_at=? WHERE order_id=?`).run(settled.category, now, row.order_id);
        alertAdmin('supplier_order_ambiguous', { providerId: provider.id, providerName: provider.name, orderRef: String(row.order_id), category: settled.category });
        report.held++;
        continue;
      }
      // Accepted: the ticker syncs its real status from the next pass on.
      db.prepare(`UPDATE supplier_queue SET status='done', last_error=NULL, updated_at=? WHERE order_id=?`).run(now, row.order_id);
      report.done++;
    }
  } finally {
    running = false;
  }
  return report;
}

// Admin view: what is waiting, with a fixed category only.
export function listSupplierQueue(db) {
  return db.prepare(
    `SELECT q.order_id, q.status, q.attempts, q.next_attempt_at, q.last_error, q.created_at,
            o.order_ref, o.quantity, o.price_inr, p.name AS provider_name, s.name AS service_name
       FROM supplier_queue q
       JOIN orders o ON o.id = q.order_id
       LEFT JOIN providers p ON p.id = q.provider_id
       LEFT JOIN services s ON s.id = o.service_id
      WHERE q.status IN ('waiting','submitting','held')
      ORDER BY q.created_at ASC`
  ).all();
}

// Admin: try this order at the next pass instead of waiting for its backoff.
export function retryQueuedNow({ db, admin, orderId, now = Date.now() }) {
  assertAdmin(admin);
  const r = db.prepare(`UPDATE supplier_queue SET next_attempt_at=?, updated_at=? WHERE order_id=? AND status='waiting'`).run(now, now, orderId);
  return r.changes === 1;
}

// Admin: cancel a queued order and refund the reservation exactly once.
export function cancelQueuedAndRefund({ db, admin, orderId, now = Date.now() }) {
  assertAdmin(admin);
  const claim = db.prepare(`UPDATE supplier_queue SET status='cancelled', updated_at=? WHERE order_id=? AND status='waiting'`).run(now, orderId);
  if (claim.changes !== 1) return { ok: false, reason: 'not_waiting' };
  const moved = db.prepare(`UPDATE orders SET status='SUBMITTING', updated_at=? WHERE id=? AND status='PENDING' AND provider_order_id IS NULL`).run(now, orderId);
  if (moved.changes !== 1) {
    db.prepare(`UPDATE supplier_queue SET status='waiting', updated_at=? WHERE order_id=?`).run(now, orderId);
    return { ok: false, reason: 'order_changed' };
  }
  settleRejected({ db, orderId, reason: 'cancelled_by_admin', now });
  return { ok: true };
}
