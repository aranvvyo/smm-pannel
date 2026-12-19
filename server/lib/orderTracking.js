// Order tracking maths and state. Pure functions plus one small circuit
// breaker, no database or network access, so every rule here is unit-tested.
//
// Ground rules (never relaxed):
//   * Nothing is invented. A value the supplier did not report is null, and
//     null is shown as "not available", never as 0.
//   * Rates and ETAs are derived only from timestamped snapshots of verified
//     supplier responses, and only when there is enough history.
//   * "Live" means the supplier itself confirmed the data recently. Cached or
//     old data is "delayed", and data that cannot be verified is "unavailable".

export const ACTIVE_STATUSES = new Set(['PENDING', 'IN_PROGRESS']);
export const FINAL_STATUSES = new Set(['COMPLETED', 'PARTIAL', 'CANCELED', 'FAILED', 'REFUNDED', 'REJECTED']);

const MIN = 60_000;
const HOUR = 3_600_000;

const num = (v) => (v === null || v === undefined || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null));

// ---------------------------------------------------------------------------
// Supplier reply validation
// ---------------------------------------------------------------------------
const KNOWN_STATUS = new Set(['PENDING', 'IN_PROGRESS', 'PROCESSING', 'PARTIAL', 'COMPLETED', 'COMPLETE',
  'CANCELED', 'CANCELLED', 'FAILED', 'REFUNDED']);

/**
 * Validate one supplier status entry. Returns { ok:false, reason } when the
 * entry must not touch the order, or { ok:true, status, startCount, remains,
 * currentCount } where every unreported number is null (never 0).
 */
export function validateSupplierStatus(st, quantity) {
  if (!st || typeof st !== 'object') return { ok: false, reason: 'empty reply' };
  if (st.error) return { ok: false, reason: 'supplier reported an error for this order' };
  const status = String(st.status ?? '').trim().toUpperCase().replace(/\s+/g, '_');
  if (!status) return { ok: false, reason: 'missing status' };
  if (!KNOWN_STATUS.has(status)) return { ok: false, reason: `unrecognised status "${status.slice(0, 40)}"` };
  const q = num(quantity);
  let remains = num(st.remains);
  if (remains !== null && (remains < 0)) return { ok: false, reason: 'negative remains' };
  if (remains !== null && q !== null && remains > q) remains = q; // cannot remain more than was ordered
  const startCount = num(st.startCount);
  if (startCount !== null && startCount < 0) return { ok: false, reason: 'negative start count' };
  const currentCount = num(st.currentCount);
  return { ok: true, status, startCount, remains, currentCount: currentCount !== null && currentCount >= 0 ? currentCount : null };
}

// ---------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------
/**
 * delivered = ordered - remaining, clamped to 0..ordered.
 * `verified` says the stored remains came from a real supplier reply. A row
 * that was never verified and is still active has an unknown progress.
 */
export function computeProgress({ quantity, status, startCount, remains, verified }) {
  const q = num(quantity);
  const st = String(status || '').toUpperCase();
  const start = num(startCount);
  const out = { quantity: q, delivered: null, remaining: null, percent: null, start_count: start !== null && start > 0 ? start : null };
  if (q === null || q <= 0) return out;
  if (st === 'COMPLETED') return { ...out, delivered: q, remaining: 0, percent: 100 };
  const isFinal = FINAL_STATUSES.has(st);
  const r = num(remains);
  if (r === null || (!verified && !isFinal)) return out;
  const remaining = Math.min(q, Math.max(0, r));
  const delivered = q - remaining;
  const percent = Math.round((delivered / q) * 1000) / 10;
  return { ...out, delivered, remaining, percent: Math.min(100, Math.max(0, percent)) };
}

// ---------------------------------------------------------------------------
// Delivery rate and ETA, from snapshots only
// ---------------------------------------------------------------------------
const RATE_MIN_SPAN_MS = 10 * MIN;
const RATE_WINDOW_MS = 6 * HOUR;
const ETA_MIN_POINTS = 3;
const ETA_MAX_MS = 30 * 24 * HOUR;

/**
 * snapshots: [{ observed_at, delivered }] (any order). Uses only rows with a
 * known delivered value inside the recent window. The newest known state is
 * carried forward to `endAt` (the last verified sync), so a stall counts.
 * Returns null unless there is real history: >= 2 snapshots spanning at least
 * 10 minutes with a strictly positive net delivery.
 */
export function computeRate(snapshots, { endAt } = {}) {
  const pts = (snapshots || [])
    .filter((s) => num(s.delivered) !== null && num(s.observed_at) !== null)
    .map((s) => ({ t: Number(s.observed_at), d: Number(s.delivered) }))
    .sort((a, b) => a.t - b.t);
  if (pts.length < 2) return null;
  const last = pts[pts.length - 1];
  const end = Math.max(last.t, num(endAt) ?? last.t);
  const recent = pts.filter((p) => end - p.t <= RATE_WINDOW_MS);
  if (recent.length < 2) return null;
  const first = recent[0];
  const span = end - first.t;
  const units = last.d - first.d;
  if (span < RATE_MIN_SPAN_MS || units <= 0) return null;
  const perHour = units / (span / HOUR);
  if (!Number.isFinite(perHour) || perHour <= 0) return null;
  return {
    per_hour: Math.round(perHour * 10) / 10,
    per_minute: Math.round((perHour / 60) * 100) / 100,
    points: recent.length,
    from: first.t,
    to: end,
    units,
  };
}

/** Approximate completion time, only from a verified rate on enough history. */
export function computeEta({ remaining, rate, state, now }) {
  if (!rate || rate.points < ETA_MIN_POINTS) return null;
  if (state !== 'live') return null;
  const r = num(remaining);
  if (r === null || r <= 0) return null;
  const ms = (r / rate.per_hour) * HOUR;
  if (!Number.isFinite(ms) || ms > ETA_MAX_MS) return null;
  return Math.round((num(now) ?? Date.now()) + ms);
}

// ---------------------------------------------------------------------------
// Polling schedule
// ---------------------------------------------------------------------------
/** Base poll interval by status and age: young orders move fast, old ones slow down. */
export function basePollMs(order, now) {
  const age = Math.max(0, now - Number(order.created_at || now));
  if (String(order.status).toUpperCase() === 'PENDING') return age < 10 * MIN ? 30_000 : 60_000;
  if (age < 10 * MIN) return 30_000;
  if (age < HOUR) return 60_000;
  if (age < 6 * HOUR) return 3 * MIN;
  if (age < 24 * HOUR) return 5 * MIN;
  return 10 * MIN;
}

/** Next poll delay: base interval, doubled per consecutive failure (cap 15 min), +-15% jitter. */
export function nextPollDelayMs(order, now, failCount = 0, rand = Math.random) {
  const base = basePollMs(order, now);
  const backoff = Math.min(15 * MIN, base * 2 ** Math.min(6, Math.max(0, failCount)));
  const jitter = 1 + (rand() * 0.3 - 0.15);
  return Math.round(Math.max(5_000, backoff * jitter));
}

// ---------------------------------------------------------------------------
// Live / Delayed / Unavailable
// ---------------------------------------------------------------------------
export function trackingState({ order, now, breakerOpen = false, demo = false }) {
  const status = String(order.status || '').toUpperCase();
  if (demo) return 'demo';
  if (!ACTIVE_STATUSES.has(status)) return 'final';
  const syncedAt = num(order.tracking_synced_at);
  const interval = basePollMs(order, now);
  const failures = Number(order.tracking_fail_count) || 0;
  if (syncedAt === null) {
    return now - Number(order.created_at || now) <= Math.max(2 * interval, 2 * MIN) ? 'delayed' : 'unavailable';
  }
  if (breakerOpen || failures >= 3) return 'unavailable';
  const age = now - syncedAt;
  if (age <= Math.max(2 * interval, 90_000)) return 'live';
  if (age <= Math.max(10 * interval, 15 * MIN)) return 'delayed';
  return 'unavailable';
}

// ---------------------------------------------------------------------------
// Per-provider circuit breaker (in memory; resets on restart, which is safe)
// ---------------------------------------------------------------------------
export class ProviderBreaker {
  constructor({ now = Date.now, rand = Math.random } = {}) {
    this.now = now; this.rand = rand; this.map = new Map();
  }
  _get(id) {
    if (!this.map.has(id)) this.map.set(id, { fails: 0, openUntil: 0 });
    return this.map.get(id);
  }
  isOpen(id) { return this._get(id).openUntil > this.now(); }
  openUntil(id) { return this._get(id).openUntil; }
  success(id) { const s = this._get(id); s.fails = 0; s.openUntil = 0; }
  /** retryAfterMs from a 429/503 Retry-After is honoured exactly (never shorter). */
  failure(id, { retryAfterMs = null } = {}) {
    const s = this._get(id);
    s.fails += 1;
    let wait = 0;
    if (retryAfterMs && retryAfterMs > 0) wait = Math.min(15 * MIN, retryAfterMs);
    else if (s.fails >= 3) wait = Math.min(15 * MIN, 30_000 * 2 ** (s.fails - 3)) * (1 + this.rand() * 0.2);
    if (wait > 0) s.openUntil = Math.max(s.openUntil, this.now() + Math.round(wait));
    return s;
  }
}
export const providerBreaker = new ProviderBreaker();

/** Parse a Retry-After header (seconds or HTTP date) into ms; null if absent or invalid. */
export function parseRetryAfter(value, now = Date.now()) {
  if (value === null || value === undefined || value === '') return null;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const when = Date.parse(String(value));
  return Number.isFinite(when) ? Math.max(0, when - now) : null;
}

export const snapshotChanged = (prev, next) => !prev
  || prev.status !== next.status
  || (prev.start_count ?? null) !== (next.start_count ?? null)
  || (prev.remains ?? null) !== (next.remains ?? null);
