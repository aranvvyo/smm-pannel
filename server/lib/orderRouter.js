import { decorateRefills, requestRefill, recoveredRefillViews } from './refills.js';
import { temporaryBlockFor } from './orderNotice.js';
import { recordRefundCandidate, SUPPLIER_REFUND_STATUSES } from './refundCandidates.js';
import { recoveredHistory } from './orderRecovery.js';
import { getDb } from '../db.js';
import { validateCommentOrder } from './commentOrder.js';
import { computePricing } from './money.js';
import { assessOrderable, trustedCost, minimumPaise } from './pricingPolicy.js';
import { floorEnforced } from './pricingMode.js';
import { createAdapter } from './provider.js';
import { queueOrderForSupplier, processSupplierQueue } from './supplierQueue.js';
import { notify } from './notifier.js';
import { refundableAfterPaid } from './orderRefund.js';
import { applySupplierCanceled } from './autoRefund.js';
import { evaluateServiceHealth, FAILURE_STATUSES as SUPPLIER_FAILURE_STATUSES } from './serviceHealth.js';
import { enqueueOrderCreated, recordOrderClosed, CLOSED_STATUSES, fxForCharge } from './discordLogs.js';
import { expireStaleDeposits } from './apirone.js';
import { logSecurity } from '../middleware/auth.js';
import { refreshPublicCounts } from './publicCounts.js';
import { ACTIVE_STATUSES, computeRate, computeEta, trackingState, validateSupplierStatus, computeProgress, providerBreaker, nextPollDelayMs, snapshotChanged } from './orderTracking.js';
import {
  InsufficientBalanceError, ProviderError, DuplicateOrderError, OrderVerifyingError, LifecycleError,
  reserveOrder, settleAccepted, settleRejected, markAmbiguous, reconcileOrder, sweepStaleSubmitting,
  classifyProviderFailure, alertAdmin,
} from './orderLifecycle.js';

// The error classes live in orderLifecycle.js; they are re-exported so existing
// importers (routes, tests) keep working unchanged.
export { InsufficientBalanceError, ProviderError, DuplicateOrderError, OrderVerifyingError, LifecycleError, reconcileOrder };

// Supplier statuses that may follow an ACCEPTED order. Anything else is treated
// as PENDING so a strange supplier value can never be stored as a final state.
const ACCEPTED_STATUSES = new Set(['PENDING', 'IN_PROGRESS', 'COMPLETED', 'PARTIAL', 'CANCELED', 'FAILED', 'REFUNDED']);

// A service the health monitor took out of the catalog cannot be sold, even when
// an admin's status flag is still 1. The same answer as a hidden service.
function healthBlocked(service) {
  return String(service?.health_state || 'live') !== 'live';
}

// ---------------------------------------------------------------------------
// ORDER PLACEMENT PIPELINE  (reserve → submit → settle)
//
//  1. Pricing + balance check (all server-side, no-loss guaranteed).
//  2. RESERVE. One transaction: conditional debit, order row (SUBMITTING), ledger
//     row and coupon use. Two concurrent submissions can never both pass the same
//     balance, so the supplier is never asked for more than the customer can pay.
//  3. SUBMIT. The supplier is called once. No retry.
//  4. SETTLE.
//       accepted (supplier returned an id)  → PENDING/IN_PROGRESS, recorded once.
//       definitively refused                → REJECTED, reservation refunded once,
//                                             coupon released.
//       anything else (timeout, 5xx, bad or
//       missing reply, record failure)      → AMBIGUOUS, held for admin
//                                             reconciliation. Never refunded or
//                                             retried automatically.
// ---------------------------------------------------------------------------
function setProviderError(db, provider, category) {
  // Admin-visible, sanitized: a fixed category, never supplier text.
  db.prepare('UPDATE providers SET last_error=?, last_success_at=NULL, updated_at=? WHERE id=?')
    .run(`Order ${category}`.slice(0, 300), Date.now(), provider.id);
}

// The supplier definitively refused (or the adapter could not be built, so the
// supplier was never contacted). Refunds the reservation exactly once. Throws.
function failRejected(db, provider, orderId, orderRef, category) {
  settleRejected({ db, orderId, reason: category, now: Date.now() });
  setProviderError(db, provider, category);
  alertAdmin(category === 'insufficient_supplier_funds' ? 'supplier_insufficient_funds' : 'supplier_order_rejected',
    { providerId: provider.id, providerName: provider.name, orderRef, category });
  throw new ProviderError();
}

// The outcome is unknown. Holds the reservation for reconciliation. Throws.
function failAmbiguous(db, provider, orderId, orderRef, category) {
  markAmbiguous(db, orderId, Date.now());
  // Admin-only: why this order is held (a fixed label, never supplier text).
  try { db.prepare('UPDATE orders SET tracking_error=? WHERE id=?').run(String(category).slice(0, 40), orderId); } catch { /* diagnostics only */ }
  setProviderError(db, provider, category);
  alertAdmin('supplier_order_ambiguous',
    { providerId: provider.id, providerName: provider.name, orderRef, category });
  throw new OrderVerifyingError(orderRef);
}

// eslint-disable-next-line max-params
export async function placeOrder({ user, serviceId, link, quantity, couponCode = null, extras = {} }) {
  const db = getDb();
  const service = db.prepare('SELECT * FROM services WHERE id=?').get(serviceId);
  if (!service || service.status !== 1 || healthBlocked(service)) {
    const e = new Error('Service is not available.'); e.code = 'BAD_SERVICE'; throw e;
  }
  // Temporary block (admin-controlled): refused before any debit or supplier call.
  const blocked = temporaryBlockFor(db, service);
  if (blocked) { const e = new Error(blocked.message); e.code = blocked.code; throw e; }
  const provider = db.prepare('SELECT * FROM providers WHERE id=? AND active=1').get(service.provider_id);
  if (!provider) { const e = new Error('Provider unavailable.'); e.code = 'BAD_PROVIDER'; throw e; }
  // The supplier must receive ITS OWN service id. Never fall back to our internal id:
  // that would send an unrelated service to the supplier. Refused before any debit.
  if (!service.provider_service_id) {
    const e = new Error('This service is not linked to a supplier service yet.'); e.code = 'UNMAPPED_SERVICE'; throw e;
  }
  quantity = Math.floor(Number(quantity));
  if (!Number.isFinite(quantity) || quantity < service.min || quantity > service.max) {
    const e = new Error(`Quantity must be between ${service.min} and ${service.max}.`); e.code = 'BAD_QTY'; throw e;
  }
  if (!link || !String(link).trim()) { const e = new Error('Target link is required.'); e.code = 'BAD_LINK'; throw e; }

  // Custom comments: only 'Comments' services take them. Validated here, before
  // any wallet or provider step, so a bad comment block never debits anything.
  // Services of any other type never send a comments field.
  const commentCheck = validateCommentOrder({ serviceType: service.type, quantity, comments: extras?.comments });
  if (!commentCheck.ok) { const e = new Error(commentCheck.message); e.code = commentCheck.code; throw e; }
  extras = { ...(extras || {}) };
  if (commentCheck.text !== null) extras.comments = commentCheck.text;
  else delete extras.comments;
  // Drip-feed fields are not priced. The supplier multiplies the quantity by the runs,
  // so a customer could pay for one run and receive many. Refused until the owner
  // decides how drip-feed is priced. Nothing is debited and the supplier is not called.
  const hasOption = (v) => v !== undefined && v !== null && v !== '';
  if (hasOption(extras.runs) || hasOption(extras.interval)) {
    logSecurity(user.id, user.email, 'order_refused_unpriced_option', 'orders', `service ${service.id}`);
    const e = new Error('Drip-feed orders are not available right now.'); e.code = 'UNPRICED_OPTION'; throw e;
  }
  delete extras.runs;
  delete extras.interval;

  // Coupon resolution + no-loss pricing (all server-side).
  const noProfit = user.no_profit === 1;
  let coupon = null;
  if (couponCode) {
    coupon = findValidCoupon(couponCode);
    if (!coupon) { const e = new Error('Invalid or expired coupon code.'); e.code = 'BAD_COUPON'; throw e; }
  }
  // No-loss gate (server-side, fail closed). The supplier cost in INR must be known
  // and recently refreshed; a selling price below the minimum markup is refused.
  // The customer sees one generic message; the reason goes to the security log.
  const enforceFloor = floorEnforced();
  const gate = assessOrderable(service, { noProfit, now: Date.now(), enforceFloor });
  if (!gate.ok) {
    logSecurity(user.id, user.email, `order_refused_${gate.code.toLowerCase()}`, 'orders', `service ${service.id}`);
    const e = new Error('This service is temporarily unavailable. Please try again later.'); e.code = 'SERVICE_UNAVAILABLE'; throw e;
  }
  const cost = trustedCost(service);
  const pricing = computePricing({
    qty: quantity,
    adminRate: service.admin_rate,
    baseRate: cost,
    noProfit,
    coupon,
  });
  if (enforceFloor && !noProfit && pricing.final < minimumPaise(quantity, cost)) {
    logSecurity(user.id, user.email, 'order_refused_below_minimum', 'orders', `service ${service.id}`);
    const e = new Error('This service is temporarily unavailable. Please try again later.'); e.code = 'SERVICE_UNAVAILABLE'; throw e;
  }
  if (coupon && pricing.price < coupon.min_order_inr) {
    const e = new Error(`Minimum order for this coupon is ${(coupon.min_order_inr / 100).toFixed(2)} INR.`); e.code = 'MIN_ORDER'; throw e;
  }

  const final = pricing.final;
  // A zero or negative price can NEVER be ordered — regardless of how
  // the service row came to be priced (a mispriced service must be
  // fixed by an admin, never exploited). Without this guard a
  // zero-priced service debits nothing (a free order) and a negative
  // price would CREDIT the wallet while placing the order (money
  // creation). The no-loss coupon clamp only guarantees final >= base;
  // it cannot protect against a non-positive base itself.
  if (!Number.isFinite(final) || final <= 0) {
    const e = new Error('This service is mispriced and cannot be ordered. Please contact support.');
    e.code = 'BAD_PRICE'; throw e;
  }
  if (quantity < 1) {
    const e = new Error('Quantity must be at least 1.'); e.code = 'BAD_QTY'; throw e;
  }
  if (user.wallet_balance < final) throw new InsufficientBalanceError();

  // STEP 2 — reserve. Debit, order row, ledger and coupon commit together, BEFORE
  // the supplier is called. Throws InsufficientBalanceError / DuplicateOrderError /
  // BAD_COUPON with nothing written.
  const linkValue = String(link).trim();
  const reserved = reserveOrder({ db, user, service, provider, quantity, link: linkValue, pricing, coupon, now: Date.now(), enforceFloor });
  const { orderId, orderRef, newBalance } = reserved;
  user.wallet_balance = newBalance;

  // STEP 3 — submit. The supplier is called exactly once; there is no retry.
  let adapter;
  try {
    adapter = createAdapter(provider.adapter, provider);
  } catch {
    // The supplier was never contacted, so this refusal is definitive.
    failRejected(db, provider, orderId, orderRef, 'factory_error');
  }

  let routed;
  try {
    routed = await adapter.placeOrder({
      service: String(service.provider_service_id),
      link: linkValue,
      quantity,
      extras,
    });
  } catch (e) {
    const { kind, category } = classifyProviderFailure(e);
    if (kind === 'retry' || (kind === 'rejected' && category === 'insufficient_supplier_funds')) {
      // The supplier is out of funds, not refusing the order. Park it: the customer
      // sees a normal Pending order and nothing about the supplier's balance.
      queueOrderForSupplier(db, { orderId, providerId: provider.id, providerServiceId: service.provider_service_id, link: linkValue, quantity, extras, reason: kind === 'retry' ? 'rate_limited' : 'insufficient_supplier_funds' });
      alertAdmin(kind === 'retry' ? 'supplier_rate_limited' : 'supplier_insufficient_funds', { providerId: provider.id, providerName: provider.name, orderRef, category });
      try { enqueueOrderCreated(db, orderId); }
      catch (err) { console.error('[discord-logs] order-created queue failed:', String(err.message).slice(0, 160)); }
      try { notify(user.id, 'order', 'Order Created', `#${orderRef} — ${service.name} × ${quantity}. Pending.`); }
      catch { /* never block on a notification */ }
      return orderWithService(db, orderId);
    }
    if (kind === 'rejected') failRejected(db, provider, orderId, orderRef, category);
    failAmbiguous(db, provider, orderId, orderRef, category);
  }

  // STEP 4 — settle. Acceptance is recorded only from a supplier reply that carries
  // an order id. A reply without one may still mean the order was created.
  const providerOrderId = routed && routed.id ? String(routed.id) : '';
  if (!providerOrderId) failAmbiguous(db, provider, orderId, orderRef, 'no_reference');

  const initialStatus = (() => {
    const s = normalizeStatus(routed.status || 'PENDING');
    return ACCEPTED_STATUSES.has(s) ? s : 'PENDING';
  })();

  let settled;
  try {
    settled = settleAccepted({
      db, orderId, providerOrderId, initialStatus,
      charge: routed.charge == null ? NaN : Number(routed.charge),
      currency: routed.currency || provider.currency || null,
      now: Date.now(),
    });
  } catch {
    failAmbiguous(db, provider, orderId, orderRef, 'record_failed');
  }
  if (!settled.ok) failAmbiguous(db, provider, orderId, orderRef, settled.category);

  db.prepare('UPDATE providers SET last_success_at=?, last_error=NULL, updated_at=? WHERE id=?')
    .run(Date.now(), Date.now(), provider.id);

  // Discord log: queued only after the order and its ledger row are committed.
  // A failure here never affects the order.
  try { enqueueOrderCreated(db, orderId); }
  catch (e) { console.error('[discord-logs] order-created queue failed:', String(e.message).slice(0, 160)); }

  try {
    notify(user.id, 'order', 'Order Created',
      `#${orderRef} — ${service.name} × ${quantity}. Accepted by supplier, ${initialStatus.replace('_', ' ')}.`);
  } catch { /* never block on a notification */ }

  return orderWithService(db, orderId);
}

function findValidCoupon(code) {
  const db = getDb();
  const now = Date.now();
  const c = db.prepare('SELECT * FROM coupons WHERE code=?').get(String(code).trim().toUpperCase());
  if (!c || c.active !== 1) return null;
  if (c.starts_at && now < c.starts_at) return null;
  if (c.expires_at && now > c.expires_at) return null;
  if (c.usage_limit != null && c.used_count >= c.usage_limit) return null;
  return c;
}

// Returns queue for "Any" order's current provider interaction. Public face of
// coupon verification used by GET /api/quote BEFORE payment.
export function quoteOrder({ serviceId, quantity, couponCode, noProfit }) {
  // Validate before touching the database: a missing or malformed id must be a
  // clean refusal, never an internal driver error echoed to the customer.
  const id = Number(serviceId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    const e = new Error('Choose a service to get a price.'); e.code = 'BAD_SERVICE'; throw e;
  }
  const db = getDb();
  const service = db.prepare('SELECT * FROM services WHERE id=?').get(id);
  if (!service || service.status !== 1 || healthBlocked(service)) { const e = new Error('Service unavailable.'); e.code = 'BAD_SERVICE'; throw e; }
  const blocked = temporaryBlockFor(db, service);
  if (blocked) { const e = new Error(blocked.message); e.code = blocked.code; throw e; }
  quantity = Math.floor(Number(quantity));
  if (!Number.isFinite(quantity) || quantity < service.min || quantity > service.max) {
    const e = new Error(`Quantity must be between ${service.min} and ${service.max}.`); e.code = 'BAD_QTY'; throw e;
  }
  const coupon = couponCode ? findValidCoupon(couponCode) : null;
  // Same no-loss gate as placeOrder: a quote is never shown for a service that cannot be sold.
  const enforceFloor = floorEnforced();
  const gate = assessOrderable(service, { noProfit, now: Date.now(), enforceFloor });
  if (!gate.ok) {
    const e = new Error('This service is temporarily unavailable. Please try again later.'); e.code = 'SERVICE_UNAVAILABLE'; throw e;
  }
  const cost = trustedCost(service);
  const pricing = computePricing({ qty: quantity, adminRate: service.admin_rate, baseRate: cost, noProfit, coupon });
  const invalidCoupon = couponCode && !coupon;
  const belowMin = coupon && pricing.price < coupon.min_order_inr;
  // Return ONLY display-safe fields — never base/provider rate, never clamp math.
  return {
    ok: true,
    serviceId: service.id,
    quantity,
    price: pricing.price,
    discount: pricing.discount,
    final: pricing.final,
    coupon: coupon ? { code: coupon.code, type: coupon.type, value: coupon.value } : null,
    invalidCoupon: Boolean(invalidCoupon),
    belowMin: Boolean(belowMin),
  };
}

// ---------------------------------------------------------------------------
// STATUS TICKER — keeps demo orders moving and syncs real providers.
// ---------------------------------------------------------------------------
let tickerStarted = false;
const TICK_MS = 10_000;

export function startOrderTicker() {
  if (tickerStarted) return;
  tickerStarted = true;
  const run = () => {
    Promise.resolve(syncOrderStatuses()).catch((e) => console.error('[instasmm] order tick error:', e.message));
    Promise.resolve(refreshPublicCounts(getDb())).catch((e) => console.error('[instasmm] public count error:', e.message));
    try { expireStaleDeposits(); } catch { /* noop */ }
    processSupplierQueue({ db: getDb() }).catch((e) => console.error('[instasmm] supplier queue error:', e.message));
  };
  run();
  setInterval(run, TICK_MS);
  console.log(`[instasmm] Order sync ticker active (every ${TICK_MS / 1000}s)`);
}

// One sync pass at a time: a slow supplier must never cause overlapping passes
// that repeat the same status requests.
let syncInFlight = null;
export function syncOrderStatuses(opts = {}) {
  if (syncInFlight) return syncInFlight;
  syncInFlight = runSyncPass(opts).finally(() => { syncInFlight = null; });
  return syncInFlight;
}

const SYNC_BATCH_LIMIT = 500; // orders per pass; at most 5 supplier calls per provider

async function runSyncPass({ now = Date.now } = {}) {
  const db = getDb();
  // Reservations left in SUBMITTING by a stopped process become AMBIGUOUS (held,
  // never refunded automatically). Done before the sync so they are not synced.
  try { sweepStaleSubmitting({ db }); } catch (e) { console.error('[instasmm] stale-order sweep error:', e.message); }
  const t0 = now();
  // Only orders that are DUE (adaptive schedule). No JOIN to services: the provider
  // order id lives on the order row, so an order whose service was later deleted
  // must STILL be synced. Never-verified orders go first, then the newest.
  const active = db.prepare(
    `SELECT o.* FROM orders o
     WHERE o.status IN ('PENDING','IN_PROGRESS')
       AND (o.tracking_next_at IS NULL OR o.tracking_next_at <= ?)
       AND NOT EXISTS (SELECT 1 FROM supplier_queue q WHERE q.order_id = o.id AND q.status IN ('waiting','submitting'))
     ORDER BY (o.tracking_synced_at IS NULL) DESC, o.created_at DESC
     LIMIT ?`
  ).all(t0, SYNC_BATCH_LIMIT);

  // Group per provider: one batch call per <=100 orders (action=status, orders="1,2,3").
  const byProvider = new Map();
  for (const order of active) {
    const provider = db.prepare('SELECT * FROM providers WHERE id=?').get(order.provider_id);
    if (!provider) continue;
    if (!byProvider.has(provider.id)) byProvider.set(provider.id, { provider, orders: [] });
    byProvider.get(provider.id).orders.push(order);
  }

  for (const { provider, orders } of byProvider.values()) {
    // Circuit breaker: while open, make NO request. Orders stay due and are tried
    // again as soon as the window closes; the customer sees "Unavailable".
    if (providerBreaker.isOpen(provider.id)) continue;
    let adapter;
    try { adapter = createAdapter(provider.adapter, provider); } catch (e) { continue; }
    const observedAt = now();

    if (typeof adapter.batchStatuses === 'function') {
      let batch = null;
      let failure = null;
      try { batch = await adapter.batchStatuses(orders, provider); }
      catch (e) { failure = e; batch = e && e.partial instanceof Map ? e.partial : null; }
      if (batch instanceof Map) {
        for (const order of orders) {
          const st = batch.get(order.id);
          if (st) applySyncResult(db, order, st, observedAt);
          else if (!failure) markTrackingFailure(db, order, 'no_entry', now());
        }
      }
      if (failure) {
        providerBreaker.failure(provider.id, { retryAfterMs: failure.retryAfterMs ?? null });
        const why = String(failure.category || 'unavailable').slice(0, 40);
        for (const order of orders) if (!(batch instanceof Map && batch.has(order.id))) markTrackingFailure(db, order, why, now());
      } else {
        providerBreaker.success(provider.id);
      }
      continue;
    }

    // Fallback: one status call per order, strictly one at a time, and it stops as
    // soon as the supplier pushes back (429 / breaker open).
    for (const order of orders) {
      if (providerBreaker.isOpen(provider.id)) break;
      try {
        const st = await adapter.orderStatus(order.provider_order_id || order.order_ref, order);
        applySyncResult(db, order, st, now());
        providerBreaker.success(provider.id);
      } catch (e) {
        providerBreaker.failure(provider.id, { retryAfterMs: e?.retryAfterMs ?? null });
        markTrackingFailure(db, order, String(e?.category || 'unavailable').slice(0, 40), now());
      }
    }
  }
}

// A failed or invalid verification never changes status, remains or money. It only
// records the failure and pushes the next attempt out with exponential backoff.
function markTrackingFailure(db, order, reason, now) {
  try {
    const fails = (Number(order.tracking_fail_count) || 0) + 1;
    db.prepare('UPDATE orders SET tracking_fail_count=?, tracking_error=?, tracking_next_at=? WHERE id=?')
      .run(fails, String(reason).slice(0, 60), now + nextPollDelayMs(order, now, fails), order.id);
  } catch (e) { console.error('[instasmm] tracking failure record error:', String(e.message).slice(0, 120)); }
}

function recordTrackingSnapshot(db, order, v, observedAt, status, startCount, remains) {
  try {
    const last = db.prepare('SELECT status, start_count, remains FROM order_tracking_snapshots WHERE order_id=? ORDER BY id DESC LIMIT 1').get(order.id);
    const next = { status, start_count: v.startCount, remains: v.remains };
    if (last && !snapshotChanged(last, next)) return; // nothing new: no duplicate row
    const prog = computeProgress({ quantity: order.quantity, status, startCount, remains, verified: true });
    db.prepare(
      `INSERT INTO order_tracking_snapshots (order_id, status, start_count, remains, current_count, delivered, observed_at, source)
       VALUES (?,?,?,?,?,?,?, 'supplier')`
    ).run(order.id, status, v.startCount, v.remains ?? (status === 'COMPLETED' ? 0 : null), v.currentCount, prog.delivered, observedAt);
    // Keep history bounded: the newest 200 snapshots per order are plenty for rate maths.
    db.prepare('DELETE FROM order_tracking_snapshots WHERE order_id=? AND id <= COALESCE((SELECT id FROM order_tracking_snapshots WHERE order_id=? ORDER BY id DESC LIMIT 1 OFFSET 200), 0)')
      .run(order.id, order.id);
  } catch (e) { console.error('[instasmm] tracking snapshot error:', String(e.message).slice(0, 120)); }
}

// Apply one verified sync result to an order row, notifying the user on status CHANGE.
function applySyncResult(db, order, st, observedAt = Date.now()) {
  const v = validateSupplierStatus(st, order.quantity);
  if (!v.ok) { markTrackingFailure(db, order, 'invalid_reply', Date.now()); return; }

  // Record "the supplier confirmed this at observedAt". Guarded so an older reply
  // (a slow request that finished after a newer one) can never overwrite newer data.
  const stamp = db.prepare(
    `UPDATE orders SET tracking_synced_at=?, tracking_fail_count=0, tracking_error=NULL, tracking_next_at=?
     WHERE id=? AND (tracking_synced_at IS NULL OR tracking_synced_at <= ?)`
  ).run(observedAt, observedAt + nextPollDelayMs(order, observedAt, 0), order.id, observedAt);
  if (Number(stamp.changes) !== 1) return;

  const status = normalizeStatus(v.status);
  const startCount = v.startCount !== null ? v.startCount : order.start_count;
  const remains = v.remains !== null ? v.remains : (status === 'COMPLETED' ? 0 : order.remains);
  const changed =
    status !== order.status ||
    (v.startCount !== null && v.startCount !== order.start_count) ||
    (v.remains !== null && v.remains !== order.remains) ||
    (status === 'COMPLETED' && order.remains !== 0) ||
    (st.charge != null && Number(st.charge) !== Number(order.provider_charge)) ||
    (st.currency && String(st.currency) !== String(order.provider_currency || ''));
  if (!changed) { recordTrackingSnapshot(db, order, v, observedAt, status, startCount, remains); return; }

  const charge = Number.isFinite(Number(st.charge)) && st.charge != null ? Number(st.charge) : order.provider_charge;
  const currency = st.currency && String(st.currency) !== 'undefined' ? String(st.currency) : order.provider_currency;
  // Store the exchange rate in force when a charge is first recorded (historical FX).
  // An unchanged charge keeps the rate it was stored with.
  const chargeChanged = charge !== order.provider_charge;
  const fxStore = chargeChanged ? fxForCharge(db, currency, charge) : order.provider_fx_rate;
  const update = { status, startCount, remains, charge, currency, fxStore: fxStore ?? null, now: Date.now() };
  let cancelRefundPaise = 0;
  if (status !== order.status && status === 'CANCELED') {
    // The SUPPLIER cancelled. Refund what the customer paid, in the same
    // transaction that claims the status change, so it can never happen twice.
    const refund = applySupplierCanceled({
      db, order,
      set: { status, startCount, remains, charge, currency, fxStore: update.fxStore, updatedAt: update.now },
    });
    if (!refund.applied) return;
    cancelRefundPaise = refund.refund_paise || 0;
  } else if (status !== order.status && SUPPLIER_REFUND_STATUSES.has(status)) {
    // Supplier stopped delivering: record a refund CANDIDATE for admin confirmation.
    // No money moves here. A lost race changes nothing.
    if (!recordRefundCandidate(db, order, update)) return;
  } else {
    // Guarded on the status we read: a cancel or refund that landed while the
    // supplier call was in flight must not be overwritten by this stale reply.
    const r = db.prepare(
      `UPDATE orders SET status=?, start_count=?, remains=?, provider_charge=?, provider_currency=?, provider_fx_rate=?, updated_at=? WHERE id=? AND status=?`
    ).run(status, startCount, remains, charge, currency, update.fxStore, update.now, order.id, order.status);
    if (Number(r.changes) !== 1) return;
  }
  recordTrackingSnapshot(db, order, v, observedAt, status, startCount, remains);

  // Financial snapshot on closure. Repeated callbacks for the same status are a no-op
  // (UNIQUE(order_id, status) in order_financial_snapshots).
  if (status !== order.status && CLOSED_STATUSES.includes(status)) {
    try { recordOrderClosed(db, order.id, status); }
    catch (e) { console.error('[discord-logs] closure record failed:', String(e.message).slice(0, 160)); }
  }

  if (status !== order.status) {
    const user = db.prepare('SELECT id FROM users WHERE id=?').get(order.user_id);
    if (user) {
      notify(user.id, 'order', `Order Update • ${status}`,
        `#${order.order_ref} is now ${status.replace('_', ' ')}${remains > 0 ? ` (${remains} remaining)` : ''}.`);
      if (cancelRefundPaise > 0) {
        notify(user.id, 'wallet', 'Refund Added',
          `₹${(cancelRefundPaise / 100).toFixed(2)} was returned to your wallet for order #${order.order_ref}.`);
      }
    }
    // A supplier cancellation or failure counts against the SERVICE. Enough of
    // them pauses it automatically; more of them quarantine it (admin review).
    if (order.service_id && SUPPLIER_FAILURE_STATUSES.includes(status)) {
      try {
        evaluateServiceHealth(db, order.service_id, { orderId: order.id, now: update.now });
      } catch (e) { console.error('[instasmm] service health update failed:', String(e.message).slice(0, 120)); }
    }
  }
}

function normalizeStatus(s) {
  s = String(s).toUpperCase().replace(/\s+/g, '_');
  const map = {
    COMPLETE: 'COMPLETED',
    PROCESSING: 'IN_PROGRESS',
    IN_PROGRESS: 'IN_PROGRESS',
    PENDING: 'PENDING',
    PARTIAL: 'PARTIAL',
    CANCELED: 'CANCELED',
    CANCELLED: 'CANCELED',
    FAILED: 'FAILED',
    REFUNDED: 'REFUNDED',
  };
  return map[s] || (s.includes('COMPLETE') ? 'COMPLETED' : s);
}

// ---------------------------------------------------------------------------
// ADMIN cancel / refill — only when the provider caps + the service advertises
// support. We call the REAL adapter; a provider error is surfaced (502), never
// faked. Cancel refunds the unused portion (remains/qty × price) into the
// wallet only when some quantity was not yet delivered.
// ---------------------------------------------------------------------------
export async function cancelOrder({ admin, orderId }) {
  const db = getDb();
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
  if (!o) { const e = new Error('Order not found.'); e.code = '404'; throw e; }
  if (!['PENDING', 'IN_PROGRESS'].includes(o.status)) {
    const e = new Error('Only pending/in-progress orders can be canceled.'); e.code = 'BAD_STATUS'; throw e;
  }
  const provider = db.prepare('SELECT * FROM providers WHERE id=?').get(o.provider_id);
  if (!provider) { const e = new Error('Provider not found.'); e.code = '404'; throw e; }
  const service = db.prepare('SELECT * FROM services WHERE id=?').get(o.service_id);
  const supportsCancel = service?.cancel === 1;

  let upstream;
  try {
    upstream = await createAdapter(provider.adapter, provider).cancel(o.provider_order_id || o.order_ref);
  } catch (e) {
    db.prepare('UPDATE providers SET last_error=?, updated_at=? WHERE id=?').run(String(e.message).slice(0, 300), Date.now(), provider.id);
    const err = new ProviderError(`Provider refused the cancel: ${e.message}`); throw err;
  }

  const now = Date.now();
  const remains = Math.min(Math.max(0, Number(o.quantity)||0), Math.max(0, Number(o.remains) || 0));
  let refundInr = supportsCancel && remains > 0
    ? Math.round((o.price_inr * remains) / Math.max(1, o.quantity))
    : 0;

  db.exec('BEGIN');
  try {
    // ATOMIC CLAIM. Only the transaction that moves the order out of
    // PENDING/IN_PROGRESS may refund. A concurrent cancel that read the same
    // status before our await changes 0 rows here and refunds nothing.
    const claim = db.prepare(
      "UPDATE orders SET status='CANCELED', remains=?, updated_at=? WHERE id=? AND status IN ('PENDING','IN_PROGRESS')"
    ).run(remains, now, o.id);
    if (claim.changes !== 1) {
      const e = new Error('Only pending/in-progress orders can be canceled.'); e.code = 'BAD_STATUS';
      throw e;   // the catch below rolls back
    }
    // Never refund past what the customer paid, including earlier manual refunds.
    refundInr = Math.min(refundInr, refundableAfterPaid(db, o));
    if (refundInr > 0) {
      // Atomic arithmetic: never a read-modify-write of the balance.
      db.prepare('UPDATE users SET wallet_balance = wallet_balance + ?, total_spent_inr = CASE WHEN total_spent_inr >= ? THEN total_spent_inr - ? ELSE 0 END WHERE id=?').run(refundInr, refundInr, refundInr, o.user_id);
      const newBalance = Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(o.user_id).wallet_balance);
      db.prepare(
        `INSERT INTO transactions (user_id, type, amount_inr, balance_after, ref_id, meta_json, created_at)
         VALUES (?, 'refund', ?, ?, ?, ?, ?)`
      ).run(o.user_id, refundInr, newBalance, o.id, JSON.stringify({ order: o.order_ref, reason: 'cancel', remains }), now);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  try { recordOrderClosed(db, o.id, 'CANCELED', now); }
  catch (e) { console.error('[discord-logs] closure record failed:', String(e.message).slice(0, 160)); }

  logSecurity(admin?.id, admin?.email, 'cancel_order', 'admin');
  notify(o.user_id, 'order', 'Order Canceled',
    `#${o.order_ref} was canceled${refundInr > 0 ? ` — ${(refundInr / 100).toFixed(2)} INR refunded.` : '.'}`);
  return { ok: true, status: 'CANCELED', refund_inr: refundInr };
}

export async function refillOrder({ admin, orderId }) {
  const result = await requestRefill({db:getDb(),user:admin,orderId});
  logSecurity(admin?.id, admin?.email, 'refill_order', 'admin');
  return result;
}

// ---------------------------------------------------------------------------
// Order masks (never expose base cost / discount mechanics / supplier order
// ids to clients — Task 8: a client must never learn the supplier's id).
// ---------------------------------------------------------------------------

/**
 * Customer-facing tracking view, computed ONLY from data already stored by the
 * background sync (never calls a supplier). Unknown values are null.
 */
export function attachTracking(db, orders, now = Date.now()) {
  const ids = orders.filter((o) => Number.isSafeInteger(Number(o.id)) && !o.manually_imported).map((o) => Number(o.id));
  if (!ids.length) return orders;
  const marks = ids.map(() => '?').join(',');
  const rows = new Map(db.prepare(
    `SELECT o.id, o.provider_id, o.status, o.quantity, o.start_count, o.remains, o.created_at, o.tracking_synced_at,
            o.tracking_fail_count, o.public_count, o.public_count_at, p.adapter
     FROM orders o LEFT JOIN providers p ON p.id=o.provider_id WHERE o.id IN (${marks})`).all(...ids).map((r) => [Number(r.id), r]));
  const snapStmt = db.prepare(
    'SELECT observed_at, delivered, current_count FROM order_tracking_snapshots WHERE order_id=? ORDER BY observed_at DESC LIMIT 60');
  return orders.map((o) => {
    const r = rows.get(Number(o.id));
    if (!r) return o;
    const demo = String(r.adapter || '').toLowerCase() === 'demo';
    const verified = r.tracking_synced_at != null;
    const state = trackingState({ order: r, now, breakerOpen: providerBreaker.isOpen?.(r.provider_id) ?? false, demo });
    const prog = computeProgress({ quantity: r.quantity, status: r.status, startCount: r.start_count, remains: r.remains, verified: verified || demo });
    const snaps = ACTIVE_STATUSES.has(String(r.status).toUpperCase()) ? snapStmt.all(r.id) : [];
    const rate = computeRate(snaps, { endAt: r.tracking_synced_at });
    const eta = computeEta({ remaining: prog.remaining, rate, state, now });
    const cur = snaps.find((x) => x.current_count != null);
    return { ...o, tracking: {
      state, verified, last_verified_at: r.tracking_synced_at ?? null,
      delivered: prog.delivered, remaining: prog.remaining, percent: prog.percent,
      start_count: prog.start_count, current_count: r.public_count ?? (verified ? (cur?.current_count ?? null) : null),
      current_count_at: r.public_count != null ? r.public_count_at : null,
      current_count_source: r.public_count != null ? 'public' : null,
      rate_per_hour: rate ? rate.per_hour : null,
      eta_at: eta, eta_approximate: eta != null,
    } };
  });
}

export function orderWithService(db, orderId) {
  const o = db.prepare(
    `SELECT o.order_ref AS order_ref, o.id, o.user_id, o.service_id, o.link, o.quantity,
            o.price_inr, o.discount_inr, o.status, o.start_count, o.remains,
            o.created_at, o.coupon_id,
            s.name AS service_name, s.description AS service_description, s.speed_hint, s.min, s.max,
            c.name AS category_name
     FROM orders o
     LEFT JOIN services s ON s.id = o.service_id
     LEFT JOIN categories c ON c.id = s.category_id
     WHERE o.id=?`).get(orderId);
  if (!o) return null;
  const { base_cost_inr: _bc, ...masked } = o; // safety (not in projection anyway)
  return attachTracking(db, decorateRefills(db,[masked]))[0];
}

export function userOrders(db, userId) {
  const current = db.prepare(
    `SELECT o.order_ref, o.id, o.service_id, o.link, o.quantity, o.price_inr, o.discount_inr,
            o.status, o.start_count, o.remains, o.created_at,
            s.name AS service_name, s.speed_hint, c.name AS category_name
     FROM orders o
     LEFT JOIN services s ON s.id = o.service_id
     LEFT JOIN categories c ON c.id = s.category_id
     WHERE o.user_id=? ORDER BY o.created_at DESC LIMIT 200`
  ).all(userId);
  const views = recoveredRefillViews(db, userId);
  const historical = recoveredHistory(db, userId).map((r) => ({ ...r, refill: views.get(r.id) || null }));
  return [...attachTracking(db, decorateRefills(db,current)), ...historical]
    .sort((a, b) => (b.created_at ?? b.imported_at) - (a.created_at ?? a.imported_at)).slice(0, 200);
}
