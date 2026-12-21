// ---------------------------------------------------------------------------
// Automatic service health: a supplier that keeps cancelling or failing orders
// loses the service from the live catalog until an admin reviews it.
//
// States (services.health_state):
//   live         normal; the service can be sold.
//   paused       taken out of ordering automatically. The customer catalog hides
//                it and the order/quote endpoints refuse it.
//   quarantined  "unstable": repeated cancellations. Also hidden, and listed
//                separately in the admin review section.
//
// The rules are counts over the recent final orders of one service:
//   failures  = CANCELED | FAILED | REFUNDED  (the supplier did not deliver)
//   finals    = any terminal status (COMPLETED, PARTIAL, + the failures)
//   paused      when failures >= 3
//   quarantined when failures >= 5, or (finals >= 6 and failures/finals >= 50%)
//
// Only an admin restores a service. A restore sets health_reset_at = now, so
// old failures no longer count and the service is not paused again at once.
// Nothing here moves money, and a decision never deletes or edits a service.
//
// Database is injected: importing this module never opens a database.
// ---------------------------------------------------------------------------

export const HEALTH_LIVE = 'live';
export const HEALTH_PAUSED = 'paused';
export const HEALTH_QUARANTINED = 'quarantined';

export const REVIEW_WINDOW_DAYS = 30;
export const PAUSE_AFTER_FAILURES = 3;
export const QUARANTINE_AFTER_FAILURES = 5;
export const QUARANTINE_RATE = 0.5;
export const QUARANTINE_MIN_FINALS = 6;

export const FAILURE_STATUSES = Object.freeze(['CANCELED', 'FAILED', 'REFUNDED']);
export const FINAL_STATUSES = Object.freeze(['COMPLETED', 'PARTIAL', ...FAILURE_STATUSES]);

const RANK = { [HEALTH_LIVE]: 0, [HEALTH_PAUSED]: 1, [HEALTH_QUARANTINED]: 2 };

const inList = (values) => values.map((v) => `'${v}'`).join(',');

// Pure: what the counts say about the service, ignoring its current state.
export function healthDecision({ failures, finals }) {
  const f = Math.max(0, Number(failures) || 0);
  const n = Math.max(0, Number(finals) || 0);
  if (f >= QUARANTINE_AFTER_FAILURES) {
    return {
      state: HEALTH_QUARANTINED,
      reason: `${f} supplier cancellations or failures in the last ${REVIEW_WINDOW_DAYS} days.`,
    };
  }
  if (n >= QUARANTINE_MIN_FINALS && f / n >= QUARANTINE_RATE) {
    return {
      state: HEALTH_QUARANTINED,
      reason: `${f} of ${n} recent orders failed (${Math.round((f / n) * 100)}%).`,
    };
  }
  if (f >= PAUSE_AFTER_FAILURES) {
    return {
      state: HEALTH_PAUSED,
      reason: `${f} supplier cancellations or failures in the last ${REVIEW_WINDOW_DAYS} days.`,
    };
  }
  return { state: HEALTH_LIVE, reason: null };
}

// Failure and final-order counts for one service inside the review window.
export function serviceFailureCounts(db, serviceId, { now = Date.now(), resetAt = null } = {}) {
  const since = Math.max(now - REVIEW_WINDOW_DAYS * 86_400_000, Number(resetAt) || 0);
  const row = db.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN status IN (${inList(FAILURE_STATUSES)}) THEN 1 ELSE 0 END), 0) AS failures,
       COUNT(*) AS finals,
       MAX(CASE WHEN status IN (${inList(FAILURE_STATUSES)}) THEN updated_at END) AS last_failure_at
     FROM orders
     WHERE service_id = ? AND status IN (${inList(FINAL_STATUSES)}) AND updated_at >= ?`
  ).get(serviceId, since);
  return {
    failures: Number(row?.failures) || 0,
    finals: Number(row?.finals) || 0,
    last_failure_at: row?.last_failure_at == null ? null : Number(row.last_failure_at),
    since,
  };
}

function recordEvent(db, { serviceId, orderId = null, kind, detail = null, actor = null, now }) {
  db.prepare(
    `INSERT INTO service_health_events (service_id, order_id, kind, detail, actor, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(serviceId, orderId, kind, detail, actor, now);
}

// Re-checks one service after a supplier failure was recorded. The state can only
// get worse here: an automatic change never restores a service an admin paused.
// Returns { changed, state, reason, failures, finals }.
export function evaluateServiceHealth(db, serviceId, { orderId = null, now = Date.now() } = {}) {
  const service = db.prepare('SELECT id, health_state, health_reset_at FROM services WHERE id=?').get(serviceId);
  if (!service) return { changed: false, state: null };
  const counts = serviceFailureCounts(db, serviceId, { now, resetAt: service.health_reset_at });
  const decision = healthDecision(counts);
  const current = String(service.health_state || HEALTH_LIVE);
  const worse = RANK[decision.state] > (RANK[current] ?? 0);
  if (!worse) {
    return { changed: false, state: current, reason: null, ...counts };
  }
  db.prepare('UPDATE services SET health_state=?, health_reason=?, health_changed_at=? WHERE id=?')
    .run(decision.state, decision.reason, now, serviceId);
  recordEvent(db, { serviceId, orderId, kind: decision.state, detail: decision.reason, actor: 'system', now });
  return { changed: true, state: decision.state, reason: decision.reason, ...counts };
}

// Admin review list: every service the system took out of the catalog.
export function listServicesForReview(db, { now = Date.now() } = {}) {
  const rows = db.prepare(
    `SELECT s.id, s.name, s.provider_service_id, s.admin_rate, s.status,
            s.health_state, s.health_reason, s.health_changed_at, s.health_reset_at,
            c.name AS category_name, p.name AS provider_name
       FROM services s
       LEFT JOIN categories c ON c.id = s.category_id
       LEFT JOIN providers p ON p.id = s.provider_id
      WHERE s.health_state IN (?, ?)
      ORDER BY s.health_changed_at DESC, s.id DESC`
  ).all(HEALTH_QUARANTINED, HEALTH_PAUSED);
  return rows.map((s) => ({
    ...s,
    ...serviceFailureCounts(db, s.id, { now, resetAt: s.health_reset_at }),
  }));
}

// One service with its history: health changes and the failed orders themselves.
export function serviceHealthDetail(db, serviceId, { now = Date.now() } = {}) {
  const s = db.prepare(
    `SELECT s.id, s.name, s.provider_service_id, s.admin_rate, s.status, s.health_state,
            s.health_reason, s.health_changed_at, s.health_reset_at,
            c.name AS category_name, p.name AS provider_name
       FROM services s
       LEFT JOIN categories c ON c.id = s.category_id
       LEFT JOIN providers p ON p.id = s.provider_id
      WHERE s.id=?`
  ).get(serviceId);
  if (!s) return null;
  const counts = serviceFailureCounts(db, serviceId, { now, resetAt: s.health_reset_at });
  const failures = db.prepare(
    `SELECT o.order_ref, o.status, o.quantity, o.price_inr, o.updated_at
       FROM orders o
      WHERE o.service_id=? AND o.status IN (${inList(FAILURE_STATUSES)}) AND o.updated_at >= ?
      ORDER BY o.updated_at DESC LIMIT 20`
  ).all(serviceId, counts.since);
  const events = db.prepare(
    `SELECT kind, detail, actor, created_at FROM service_health_events
      WHERE service_id=? ORDER BY id DESC LIMIT 50`
  ).all(serviceId);
  // `failed_orders` is the list; the counts keep their own failure_count field.
  return { ...s, ...counts, failure_count: counts.failures, failed_orders: failures, events };
}

// Puts a reviewed service back in the catalog. Old failures stop counting.
export function restoreServiceHealth(db, { serviceId, adminEmail = null, now = Date.now() }) {
  const service = db.prepare('SELECT id, health_state FROM services WHERE id=?').get(serviceId);
  if (!service) return { ok: false, code: 'NOT_FOUND' };
  db.prepare('UPDATE services SET health_state=?, health_reason=NULL, health_changed_at=?, health_reset_at=? WHERE id=?')
    .run(HEALTH_LIVE, now, now, serviceId);
  recordEvent(db, { serviceId, kind: 'restore', detail: 'Restored to the live catalog by an admin.', actor: adminEmail, now });
  return { ok: true, previous_state: service.health_state };
}
