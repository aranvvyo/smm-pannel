// Runtime state for the ScrapeCreators API keys (up to 5) and the rotation.
//
// The admin panel stores keys encrypted in the settings table; this module holds
// the resolved copies plus the health of each key, and answers "which key shall
// this request use". It has no database import, so parsing tests can load the
// adapter without opening the app database.
//
// Rules:
//  * Keep using the current healthy key. Rotate only when it cannot serve.
//  * Order: 1 -> 2 -> 3 -> 4 -> 5 -> 1 (a key joins again only after its
//    cooldown ends; it is never used while cooling down).
//  * 401/403 marks a key invalid until an admin tests or saves it again.
//  * 402 marks it exhausted and starts a cooldown.
//  * 429 respects Retry-After; 5xx/timeouts use a short cooldown.
//  * A 400/404 (bad request, profile not found) never rotates: the request is
//    wrong, not the key.
//  * Nothing here ever returns a key to an API response.

import { getJson } from './studioHttp.js';

export const MAX_KEYS = 5;
export const EXHAUSTED_COOLDOWN_MS = 15 * 60 * 1000; // re-check an exhausted key after 15 min
export const TEMP_COOLDOWN_MS = 60 * 1000;           // 5xx / timeout

const mkKey = (slot) => ({
  slot,
  key: '',
  enabled: true,
  status: 'empty',       // empty | available | cooldown | exhausted | invalid | disabled
  cooldownUntil: 0,
  lastError: null,
  lastOkAt: null,
  lastUsedAt: null,
});

const state = {
  keys: Array.from({ length: MAX_KEYS }, (_, i) => mkKey(i + 1)),
  current: 0,            // slot in use, 0 = none yet
  enabled: true,         // global integration switch
  source: 'none',        // 'admin' | 'env' | 'none'
  envKey: '',
  requests: 0,
  failovers: 0,
  lastRequestAt: null,
  lastRequestCode: null,
  lastRequestStatus: null,
  lastOkAt: null,
};

function statusOf(k, now) {
  if (!k.key) return 'empty';
  if (!k.enabled) return 'disabled';
  if (k.status === 'invalid') return 'invalid';
  if (k.status === 'exhausted') {
    return k.cooldownUntil > now ? 'exhausted' : 'available';
  }
  if (k.status === 'cooldown') {
    return k.cooldownUntil > now ? 'cooldown' : 'available';
  }
  return 'available';
}

const usable = (k, now) => {
  const s = statusOf(k, now);
  return s === 'available';
};

// Replace the key list. Each entry: { slot, key, enabled }.
export function configureKeys(keys = []) {
  const now = Date.now();
  const next = Array.from({ length: MAX_KEYS }, (_, i) => {
    const slot = i + 1;
    const prev = state.keys.find((k) => k.slot === slot) || mkKey(slot);
    const input = keys.find((k) => Number(k.slot) === slot);
    if (!input) return mkKey(slot);
    return {
      ...mkKey(slot),
      key: String(input.key || '').trim(),
      enabled: input.enabled !== false,
      // A key that changes value starts healthy again.
      status: prev.key && prev.key === String(input.key || '').trim() ? prev.status : (input.status || 'available'),
      cooldownUntil: prev.key === String(input.key || '').trim() ? prev.cooldownUntil : 0,
      lastError: prev.key === String(input.key || '').trim() ? prev.lastError : null,
      lastOkAt: prev.key === String(input.key || '').trim() ? prev.lastOkAt : null,
      lastUsedAt: prev.lastUsedAt || null,
      seenAt: now,
    };
  });
  state.keys = next;
  if (!state.current || !next.find((k) => k.slot === state.current)?.key) state.current = next.find((k) => k.key)?.slot || 0;
  state.source = next.some((k) => k.key) ? 'admin' : (state.envKey ? 'env' : 'none');
  return snapshot();
}

export function setGlobalEnabled(enabled) {
  state.enabled = enabled !== false;
  return state.enabled;
}

export function setEnvKey(key) {
  state.envKey = String(key || '').trim();
  return state.envKey;
}

// All key slots with health. Never includes the key itself.
export function keysSnapshot(now = Date.now()) {
  return state.keys.map((k) => ({
    slot: k.slot,
    configured: Boolean(k.key),
    enabled: k.key ? k.enabled : false,
    status: statusOf(k, now),
    cooldown_until: statusOf(k, now) === 'available' ? null : (k.cooldownUntil || null),
    last_error: k.lastError,
    last_ok_at: k.lastOkAt,
    last_used_at: k.lastUsedAt,
    active: state.current === k.slot,
  }));
}

export function snapshot() {
  return {
    keys: keysSnapshot(),
    current: state.current,
    enabled: state.enabled,
    source: state.source,
    requests: state.requests,
    failovers: state.failovers,
    last_ok_at: state.lastOkAt,
    lastRequestAt: state.lastRequestAt,
    lastRequestCode: state.lastRequestCode,
    lastRequestStatus: state.lastRequestStatus,
  };
}

export function rotationStats() {
  return {
    current: state.current,
    requests: state.requests,
    failovers: state.failovers,
    last_ok_at: state.lastOkAt,
  };
}

// The key the next request should use, or null when nothing can serve it.
// `skip` holds slots already tried for THIS request.
export function pickKey(skip = new Set(), now = Date.now()) {
  if (!state.enabled) return null;
  const start = state.current > 0 ? state.current : 1; // 0 = nothing used yet, start at slot 1
  for (let step = 0; step < MAX_KEYS; step++) {
    const slot = (((start - 1 + step) % MAX_KEYS) + MAX_KEYS) % MAX_KEYS + 1; // start at current, wrap 1..5
    if (skip.has(slot)) continue;
    const k = state.keys[slot - 1];
    if (!k || !k.key) continue;
    if (!usable(k, now)) continue;
    state.current = slot;
    k.lastUsedAt = now;
    return { slot, key: k.key };
  }
  // No usable saved key: the environment key is the last resort. It has no slot
  // in the rotation, so its health is not tracked.
  const envKey = envKeyOf();
  if (!skip.has(0) && envKey) return { slot: 0, key: envKey };
  return null;
}

const envKeyOf = () => state.envKey || String(process.env.SCRAPECREATORS_API_KEY || '').trim();

export function activeKey() {
  const k = state.keys[state.current - 1];
  if (k && k.key && state.enabled && usable(k, Date.now())) return k.key;
  return envKeyOf();
}

export function providerEnabled() {
  return state.enabled;
}

export function anyKeyConfigured() {
  return state.keys.some((k) => k.key) || Boolean(envKeyOf());
}

export function providerSource() {
  if (state.keys.some((k) => k.key)) return 'admin';
  return envKeyOf() ? 'env' : 'none';
}

export function noteSuccess(slot) {
  const now = Date.now();
  state.requests += 1;
  state.lastOkAt = now;
  state.lastRequestAt = now;
  state.lastRequestCode = null;
  state.lastRequestStatus = 200;
  if (slot === 0) return;
  const k = state.keys[slot - 1];
  if (!k) return;
  k.status = 'available';
  k.cooldownUntil = 0;
  k.lastError = null;
  k.lastOkAt = now;
}

// Record a failed provider call. `retryAfterMs` comes from a 429 header.
export function noteFailure(slot, code, retryAfterMs = 0) {
  const now = Date.now();
  state.lastRequestAt = now;
  state.lastRequestCode = code || 'PROVIDER';
  state.lastRequestStatus = null;
  if (slot === 0) return;
  const k = state.keys[slot - 1];
  if (!k) return;
  k.lastError = code || 'PROVIDER';
  if (code === 'AUTH') {
    k.status = 'invalid';
    k.cooldownUntil = 0;
  } else if (code === 'CREDITS') {
    k.status = 'exhausted';
    k.cooldownUntil = now + EXHAUSTED_COOLDOWN_MS;
  } else if (code === 'RATE_LIMIT') {
    k.status = 'cooldown';
    k.cooldownUntil = now + Math.max(1_000, Number(retryAfterMs) || TEMP_COOLDOWN_MS);
  } else if (code === 'TIMEOUT' || code === 'PROVIDER') {
    k.status = 'cooldown';
    k.cooldownUntil = now + TEMP_COOLDOWN_MS;
  }
  // Anything else (400/404) leaves the key healthy: the request was wrong.
}

export function bumpFailover() {
  state.failovers += 1;
}

export function noteProviderRequest(code = null, status = null) {
  state.lastRequestAt = Date.now();
  state.lastRequestCode = code || null;
  state.lastRequestStatus = status;
}

// Allow the admin (or a successful test) to clear a blocked key. An invalid key
// is only cleared by a real validation, never by a plain switch.
export function clearKeyHealth(slot, status = 'available') {
  const k = state.keys[slot - 1];
  if (!k) return null;
  k.status = status;
  k.cooldownUntil = 0;
  if (status === 'available') k.lastError = null;
  return keysSnapshot();
}

export function setKeyEnabledState(slot, enabled) {
  const k = state.keys[slot - 1];
  if (!k) return null;
  k.enabled = Boolean(enabled);
  if (k.enabled && k.status === 'disabled') k.status = 'available';
  return keysSnapshot();
}

// ---------------------------------------------------------------------------
// Request manager. Every Creator Studio provider call goes through this.
//  * tries at most one time per key, never in a loop;
//  * failover only for key/availability errors (AUTH, CREDITS, RATE_LIMIT,
//    TIMEOUT, PROVIDER). A bad request or a missing profile is returned as is.
// ---------------------------------------------------------------------------
const FAILOVER_CODES = new Set(['AUTH', 'CREDITS', 'RATE_LIMIT', 'TIMEOUT', 'PROVIDER']);

export async function providerGetJson(url, { fetchImpl, retries = 2, timeoutMs = 9000 } = {}) {
  const tried = new Set();
  let lastError = null;
  for (;;) {
    const chosen = pickKey(tried);
    if (!chosen) {
      // One credential failed: report its real reason (AUTH, CREDITS, ...).
      // Several failed: say that every key is unavailable.
      if (tried.size <= 1 && lastError) throw lastError;
      const e = new Error(tried.size
        ? 'All ScrapeCreators API keys are unavailable right now. Add credits or wait for a cooldown, then try again.'
        : 'No ScrapeCreators API key is configured.');
      e.code = tried.size ? 'ALL_KEYS_UNAVAILABLE' : 'NOT_CONFIGURED';
      throw e;
    }
    if (tried.size > 0) bumpFailover();
    tried.add(chosen.slot);
    try {
      const data = await getJson(url, { headers: { 'x-api-key': chosen.key }, fetchImpl, retries, timeoutMs });
      noteSuccess(chosen.slot);
      return data;
    } catch (err) {
      lastError = err;
      noteFailure(chosen.slot, err?.code, err?.retryAfterMs);
      if (!FAILOVER_CODES.has(err?.code)) throw err;
      if (tried.size >= MAX_KEYS + 1) throw err;
    }
  }
}

// Exported for tests: reset the whole runtime.
export function resetProviderState() {
  state.keys = Array.from({ length: MAX_KEYS }, (_, i) => mkKey(i + 1));
  state.current = 0;
  state.enabled = true;
  state.source = 'none';
  state.envKey = '';
  state.requests = 0;
  state.failovers = 0;
  state.lastRequestAt = null;
  state.lastRequestCode = null;
  state.lastRequestStatus = null;
  state.lastOkAt = null;
}

// Legacy single-key helpers kept so existing callers keep working.
export function configureProvider(next = {}) {
  if (typeof next.key === 'string') {
    const slot = 1;
    const keys = state.keys.map((k) => ({ slot: k.slot, key: k.slot === slot ? next.key : k.key, enabled: k.enabled }));
    configureKeys(keys);
    state.current = next.key ? slot : 0;
  }
  if (typeof next.enabled === 'boolean') state.enabled = next.enabled;
  if (typeof next.source === 'string') state.source = next.source;
  return snapshot();
}

export function providerState() {
  return {
    key: activeKey(),
    enabled: state.enabled,
    source: state.source,
    lastRequestAt: state.lastRequestAt,
    lastRequestCode: state.lastRequestCode,
    lastRequestStatus: state.lastRequestStatus,
    ...rotationStats(),
  };
}

export function recordProviderRequest(code = null, status = null) {
  noteProviderRequest(code, status);
}
