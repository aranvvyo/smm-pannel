// Admin management of the ScrapeCreators integration (up to five API keys).
//
//  * Every key is write-only. It is stored encrypted with secretBox.js
//    (BACKUP_ENCRYPTION_KEY) and is never returned.
//  * A new key is tested against GET /v1/account/credit-balance (free) before
//    it is saved. A failed test keeps the previous value of that slot.
//  * Slot 1 keeps the original setting name (sc_api_key_enc), so an existing
//    single-key install is upgraded in place, without a migration.
//  * Balance is cached per key for 10 minutes; daily usage for 1 hour. Checking
//    is free of credits, but the cache still avoids pointless calls.
//  * Rotation, cooldowns and invalidation live in studioProvider.js.
//  * Error text never contains a key: studioHttp.js builds generic messages.

import { encryptSecret, readSecret, secretKeyConfigured } from './secretBox.js';
import { getJson } from './studioHttp.js';
import {
  configureKeys, setGlobalEnabled, setEnvKey, setKeyEnabledState, clearKeyHealth,
  keysSnapshot, snapshot, activeKey, MAX_KEYS,
} from './studioProvider.js';

export const K = Object.freeze({
  keyEnc: 'sc_api_key_enc',
  enabled: 'sc_api_enabled',
  low: 'sc_low_credit_threshold',
  critical: 'sc_critical_credit_threshold',
  balance: 'sc_balance_json',
  usage: 'sc_usage_json',
  lastCheckOk: 'sc_last_check_ok_at',
  lastCheckStatus: 'sc_last_check_status',
  lastCheckAt: 'sc_last_check_at',
  lastError: 'sc_last_error',
});

// Per-slot settings. Slot 1 reuses the original single-key names.
export const slotKeyEnc = (slot) => (slot === 1 ? K.keyEnc : `sc_key_${slot}_enc`);
export const slotEnabled = (slot) => (slot === 1 ? 'sc_key_1_enabled' : `sc_key_${slot}_enabled`);
export const slotBalance = (slot) => `sc_key_${slot}_balance`;
export const slotLastError = (slot) => `sc_key_${slot}_last_error`;

const API = 'https://api.scrapecreators.com';
const BALANCE_TTL_MS = 10 * 60 * 1000;
const USAGE_TTL_MS = 60 * 60 * 1000;

export const BALANCE_ENDPOINT = '/v1/account/credit-balance';
export const USAGE_ENDPOINT = '/v1/account/get-daily-usage-count';

const readSetting = (db, key) => {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  return row ? String(row.value) : undefined;
};
const writeSetting = (db, key, value) => {
  db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, String(value));
};
const deleteSetting = (db, key) => { db.prepare('DELETE FROM settings WHERE key=?').run(key); };

function readJsonSetting(db, key) {
  try { return JSON.parse(readSetting(db, key) || 'null'); } catch { return null; }
}

export function maskKey(key) {
  const text = String(key || '');
  if (!text) return null;
  return `••••••••${text.slice(-4)}`;
}

const slotRange = (slot) => Number.isInteger(Number(slot)) && Number(slot) >= 1 && Number(slot) <= MAX_KEYS;

function storedKeyAt(db, slot, env) {
  if (!slotRange(slot)) return '';
  const enc = readSetting(db, slotKeyEnc(Number(slot)));
  if (!enc) return '';
  try { return String(readSecret(enc, env) || '').trim(); } catch { return ''; }
}

export function effectiveKey(db, env = process.env) {
  for (let slot = 1; slot <= MAX_KEYS; slot++) {
    const key = storedKeyAt(db, slot, env);
    if (key) return key;
  }
  return String(env.SCRAPECREATORS_API_KEY || '').trim();
}

export function keySource(db, env = process.env) {
  for (let slot = 1; slot <= MAX_KEYS; slot++) if (storedKeyAt(db, slot, env)) return 'admin';
  return String(env.SCRAPECREATORS_API_KEY || '').trim() ? 'env' : 'none';
}

// Every configured slot, decrypted, in slot order.
export function storedKeys(db, env = process.env) {
  const out = [];
  for (let slot = 1; slot <= MAX_KEYS; slot++) {
    const key = storedKeyAt(db, slot, env);
    if (!key) continue;
    out.push({ slot, key, enabled: readSetting(db, slotEnabled(slot)) !== '0' });
  }
  return out;
}

// Push the saved configuration into the runtime the adapters read.
export function applyRuntime(db, env = process.env) {
  setGlobalEnabled(readSetting(db, K.enabled) !== '0');
  setEnvKey(String(env.SCRAPECREATORS_API_KEY || '').trim());
  return configureKeys(storedKeys(db, env));
}

export function thresholds(db) {
  const low = Number(readSetting(db, K.low));
  const critical = Number(readSetting(db, K.critical));
  return {
    low: Number.isFinite(low) && low >= 0 ? Math.round(low) : 20,
    critical: Number.isFinite(critical) && critical >= 0 ? Math.round(critical) : 5,
  };
}

export function creditLevel(credits, { low, critical }) {
  if (credits === null || credits === undefined) return 'unknown';
  if (credits <= 0) return 'zero';
  if (credits <= critical) return 'critical';
  if (credits <= low) return 'low';
  return 'ok';
}

async function fetchBalance(key, { fetchImpl = globalThis.fetch } = {}) {
  if (!key) {
    const e = new Error('No ScrapeCreators API key is configured.');
    e.code = 'NOT_CONFIGURED';
    throw e;
  }
  const url = `${API}${BALANCE_ENDPOINT}`;
  const data = await getJson(url, { headers: { 'x-api-key': key }, retries: 1, fetchImpl });
  const raw = data?.creditCount ?? data?.credit_count ?? data?.credits;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    const e = new Error('The provider did not return a credit balance.');
    e.code = 'PROVIDER';
    throw e;
  }
  return Math.max(0, Math.round(n));
}

const safeMessage = (err) => {
  const code = err?.code || 'PROVIDER';
  const map = {
    AUTH: 'The provider rejected this API key (HTTP 401).',
    CREDITS: 'Payment required (HTTP 402): this key has no credits left. Add credits or use another funded key.',
    NOT_FOUND: 'The provider did not find the account endpoint (HTTP 404).',
    RATE_LIMIT: 'The provider asked us to slow down (HTTP 429). Try again shortly.',
    TIMEOUT: 'The provider did not answer in time.',
    NOT_CONFIGURED: 'No ScrapeCreators API key is configured.',
    PROVIDER: 'The provider could not complete the request.',
  };
  return map[code] || 'The provider could not complete the request.';
};

// Test one key without writing anything.
export async function testKey(rawKey, { fetchImpl } = {}) {
  const key = String(rawKey || '').trim();
  if (!key) return { ok: false, code: 'NOT_CONFIGURED', message: safeMessage({ code: 'NOT_CONFIGURED' }) };
  if (key.length < 12) return { ok: false, code: 'AUTH', message: 'That API key looks too short to be valid.' };
  try {
    const credits = await fetchBalance(key, { fetchImpl });
    return { ok: true, code: 'OK', credits, message: `Key is valid. ${credits} credits available.` };
  } catch (err) {
    return { ok: false, code: err?.code || 'PROVIDER', message: safeMessage(err) };
  }
}

function saveAll(db, values) {
  db.exec('BEGIN');
  try {
    for (const [k, v] of Object.entries(values)) writeSetting(db, k, v);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
    throw err;
  }
}

// Save or replace one key slot (default 1). Validates first; writes only when
// the new key works.
export async function saveKey(db, rawKey, { env = process.env, fetchImpl, slot = 1 } = {}) {
  const n = Number(slot);
  if (!slotRange(n)) {
    const e = new Error(`Choose a key slot between 1 and ${MAX_KEYS}.`);
    e.status = 400;
    throw e;
  }
  const key = String(rawKey || '').trim();
  if (!key) {
    const e = new Error('Enter the ScrapeCreators API key.');
    e.status = 400;
    throw e;
  }
  if (!secretKeyConfigured(env)) {
    const e = new Error('The server encryption key BACKUP_ENCRYPTION_KEY is not set (at least 32 characters). Ask the site owner to add it, then save the API key again.');
    e.status = 400;
    e.code = 'SECRET_KEY_MISSING';
    throw e;
  }
  // Two slots with the same key would waste a rotation step.
  for (let other = 1; other <= MAX_KEYS; other++) {
    if (other === n) continue;
    if (storedKeyAt(db, other, env) === key) {
      const e = new Error(`This key is already saved in API key ${other}. Use a different key.`);
      e.status = 400;
      e.code = 'DUPLICATE_KEY';
      throw e;
    }
  }
  const check = await testKey(key, { fetchImpl });
  if (!check.ok) {
    const e = new Error(`${check.message} The previous key stays active.`);
    e.status = 400;
    e.code = check.code;
    throw e;
  }
  const previous = readSetting(db, slotKeyEnc(n));
  const previousEnabled = readSetting(db, slotEnabled(n));
  const enc = encryptSecret(key, env);
  const now = Date.now();
  saveAll(db, {
    [slotKeyEnc(n)]: enc,
    [slotEnabled(n)]: '1',
    [slotBalance(n)]: JSON.stringify({ credits: check.credits, at: now }),
    [slotLastError(n)]: '',
    [K.lastCheckAt]: now,
    [K.lastCheckOk]: now,
    [K.lastCheckStatus]: 'ok',
    ...(n === 1 ? { [K.balance]: JSON.stringify({ credits: check.credits, at: now }) } : {}),
  });
  try {
    applyRuntime(db, env);
  } catch (err) {
    saveAll(db, {
      [slotKeyEnc(n)]: previous ?? '',
      [slotEnabled(n)]: previousEnabled ?? '1',
    });
    applyRuntime(db, env);
    throw err;
  }
  return {
    ok: true,
    slot: n,
    credits: check.credits,
    warning: check.credits <= 0 ? 'This key is valid but has 0 credits. Profile requests will fail until it is topped up.' : null,
  };
}

// Remove one key slot. The other slots keep working.
export function deleteKey(db, slot, env = process.env) {
  const n = Number(slot);
  if (!slotRange(n)) {
    const e = new Error(`Choose a key slot between 1 and ${MAX_KEYS}.`);
    e.status = 400;
    throw e;
  }
  if (!storedKeyAt(db, n, env)) {
    const e = new Error(`API key ${n} is empty.`);
    e.status = 404;
    throw e;
  }
  saveAll(db, {
    [slotKeyEnc(n)]: '',
    [slotEnabled(n)]: '1',
    [slotBalance(n)]: '',
    [slotLastError(n)]: '',
  });
  applyRuntime(db, env);
  return { ok: true, slot: n };
}

export function setKeyEnabled(db, slot, enabled, env = process.env) {
  const n = Number(slot);
  if (!slotRange(n)) {
    const e = new Error(`Choose a key slot between 1 and ${MAX_KEYS}.`);
    e.status = 400;
    throw e;
  }
  if (!storedKeyAt(db, n, env)) {
    const e = new Error(`Save API key ${n} before changing its switch.`);
    e.status = 400;
    throw e;
  }
  writeSetting(db, slotEnabled(n), enabled ? '1' : '0');
  applyRuntime(db, env);
  setKeyEnabledState(n, Boolean(enabled));
  return { ok: true, slot: n, enabled: Boolean(enabled) };
}

export function setEnabled(db, enabled, env = process.env) {
  if (!effectiveKey(db, env)) {
    const e = new Error('Save an API key before changing the integration switch.');
    e.status = 400;
    throw e;
  }
  writeSetting(db, K.enabled, enabled ? '1' : '0');
  applyRuntime(db, env);
  return { enabled: Boolean(enabled) };
}

export function setThresholds(db, { low, critical } = {}) {
  const out = {};
  if (low !== undefined) {
    const n = Number(low);
    if (!Number.isFinite(n) || n < 0 || n > 1000000) {
      const e = new Error('The low-credit threshold must be a number of 0 or more.');
      e.status = 400;
      throw e;
    }
    out[K.low] = Math.round(n);
  }
  if (critical !== undefined) {
    const n = Number(critical);
    if (!Number.isFinite(n) || n < 0 || n > 1000000) {
      const e = new Error('The critical-credit threshold must be a number of 0 or more.');
      e.status = 400;
      throw e;
    }
    out[K.critical] = Math.round(n);
  }
  saveAll(db, out);
  return thresholds(db);
}

export async function getBalance(db, { force = false, env = process.env, fetchImpl } = {}) {
  const cached = readJsonSetting(db, K.balance);
  const fresh = cached && Number.isFinite(Number(cached.at)) && Date.now() - Number(cached.at) < BALANCE_TTL_MS;
  if (!force && fresh && cached.credits !== null && cached.credits !== undefined) {
    return { credits: Number(cached.credits), fetched_at: Number(cached.at), cache: 'hit' };
  }
  const key = effectiveKey(db, env);
  if (!key) return { credits: null, fetched_at: null, cache: 'none', error: 'No ScrapeCreators API key is configured.' };
  try {
    const credits = await fetchBalance(key, { fetchImpl });
    const at = Date.now();
    writeSetting(db, K.balance, JSON.stringify({ credits, at }));
    if (credits > 0) writeSetting(db, K.lastError, '');
    return { credits, fetched_at: at, cache: 'live' };
  } catch (err) {
    writeSetting(db, K.lastError, `${err?.code || 'PROVIDER'}: ${safeMessage(err)}`);
    if (cached && cached.credits !== null && cached.credits !== undefined) {
      return { credits: Number(cached.credits), fetched_at: Number(cached.at), cache: 'stale', error: safeMessage(err), code: err?.code || 'PROVIDER' };
    }
    return { credits: null, fetched_at: null, cache: 'none', error: safeMessage(err), code: err?.code || 'PROVIDER' };
  }
}

// Balance of one key slot, cached per slot for 10 minutes.
export async function getSlotBalance(db, slot, { force = false, env = process.env, fetchImpl } = {}) {
  const n = Number(slot);
  const key = storedKeyAt(db, n, env);
  if (!key) return { credits: null, fetched_at: null, cache: 'none', error: 'No key saved in this slot.' };
  const cached = readJsonSetting(db, slotBalance(n));
  const fresh = cached && Number.isFinite(Number(cached.at)) && Date.now() - Number(cached.at) < BALANCE_TTL_MS;
  if (!force && fresh) return { credits: Number(cached.credits), fetched_at: Number(cached.at), cache: 'hit' };
  try {
    const credits = await fetchBalance(key, { fetchImpl });
    const at = Date.now();
    writeSetting(db, slotBalance(n), JSON.stringify({ credits, at }));
    writeSetting(db, slotLastError(n), '');
    return { credits, fetched_at: at, cache: 'live' };
  } catch (err) {
    writeSetting(db, slotLastError(n), `${err?.code || 'PROVIDER'}: ${safeMessage(err)}`);
    if (cached) return { credits: Number(cached.credits), fetched_at: Number(cached.at), cache: 'stale', error: safeMessage(err), code: err?.code || 'PROVIDER' };
    return { credits: null, fetched_at: null, cache: 'none', error: safeMessage(err), code: err?.code || 'PROVIDER' };
  }
}

export async function getDailyUsage(db, { force = false, env = process.env, fetchImpl } = {}) {
  const cached = readJsonSetting(db, K.usage);
  if (!force && cached && Number.isFinite(Number(cached.at)) && Date.now() - Number(cached.at) < USAGE_TTL_MS) {
    return { days: cached.days || [], fetched_at: Number(cached.at), cache: 'hit' };
  }
  const key = effectiveKey(db, env);
  if (!key) return { days: [], fetched_at: null, cache: 'none', error: 'No ScrapeCreators API key is configured.' };
  try {
    const data = await getJson(`${API}${USAGE_ENDPOINT}`, { headers: { 'x-api-key': key }, retries: 1, fetchImpl });
    const rows = Array.isArray(data) ? data : (data?.usage || data?.items || []);
    const days = rows.slice(-30).map((row) => ({
      date: row?.usage_date || row?.date || null,
      credits: Number(row?.total_credits ?? row?.credits ?? 0) || 0,
      requests: Number(row?.request_count ?? row?.requests ?? 0) || 0,
    }));
    const at = Date.now();
    writeSetting(db, K.usage, JSON.stringify({ days, at }));
    return { days, fetched_at: at, cache: 'live' };
  } catch (err) {
    if (cached) return { days: cached.days || [], fetched_at: Number(cached.at), cache: 'stale', error: safeMessage(err) };
    return { days: [], fetched_at: null, cache: 'none', error: safeMessage(err) };
  }
}

// Test the key saved in one slot.
export async function testSlot(db, slot, { env = process.env, fetchImpl } = {}) {
  const n = Number(slot);
  const key = storedKeyAt(db, n, env);
  if (!key) {
    const e = new Error(`No key saved in slot ${n}.`);
    e.status = 400;
    throw e;
  }
  const out = await testKey(key, { fetchImpl });
  const at = Date.now();
  if (out.ok) {
    clearKeyHealth(n, 'available');
    saveAll(db, {
      [slotBalance(n)]: JSON.stringify({ credits: out.credits, at }),
      [slotLastError(n)]: '',
      [K.lastCheckAt]: at,
      ...(out.credits > 0 ? { [K.lastCheckOk]: at } : {}),
      [K.lastCheckStatus]: 'ok',
    });
  } else {
    saveAll(db, { [slotLastError(n)]: `${out.code}: ${out.message}`, [K.lastCheckAt]: at, [K.lastCheckStatus]: out.code || 'error' });
  }
  return { ...out, slot: n, checked_at: at };
}

// Test every configured slot, one after another (no burst).
export async function testAllSlots(db, { env = process.env, fetchImpl } = {}) {
  const results = [];
  for (let slot = 1; slot <= MAX_KEYS; slot++) {
    if (!storedKeyAt(db, slot, env)) continue;
    results.push(await testSlot(db, slot, { env, fetchImpl }));
  }
  return { ok: results.every((r) => r.ok) && results.length > 0, results };
}

// Run the balance check used by the legacy "Test connection" button.
export async function testConnection(db, { env = process.env, fetchImpl } = {}) {
  const key = effectiveKey(db, env);
  const at = Date.now();
  const out = await testKey(key, { fetchImpl });
  saveAll(db, {
    [K.lastCheckAt]: at,
    [K.lastCheckStatus]: out.ok ? 'ok' : (out.code || 'error'),
    ...(out.ok ? { [K.lastCheckOk]: at, [K.lastError]: '' } : { [K.lastError]: `${out.code}: ${out.message}` }),
    ...(out.ok ? { [K.balance]: JSON.stringify({ credits: out.credits, at }) } : {}),
  });
  return { ...out, checked_at: at };
}

// Everything the admin panel shows. No key, no ciphertext.
export async function adminStatus(db, { env = process.env, fetchImpl, usage = true, keys = true } = {}) {
  const key = effectiveKey(db, env);
  const source = keySource(db, env);
  const enabledSetting = readSetting(db, K.enabled);
  const t = thresholds(db);
  const configuredKeys = storedKeys(db, env);
  const ledger = keysSnapshot();
  const summary = {
    max_keys: MAX_KEYS,
    configured: configuredKeys.length,
    env_fallback: Boolean(String(env.SCRAPECREATORS_API_KEY || '').trim()) && configuredKeys.length === 0,
  };

  // Per-key status + cached balance. Balance reads are free of credits.
  const keyRows = [];
  let totalCredits = 0;
  let priced = 0;
  for (let slot = 1; slot <= MAX_KEYS; slot++) {
    const has = configuredKeys.some((k) => k.slot === slot);
    const health = ledger.find((k) => k.slot === slot) || { status: has ? 'available' : 'empty', active: false };
    let balance = null;
    if (has) {
      balance = await getSlotBalance(db, slot, { env, fetchImpl });
      if (balance.credits !== null && balance.credits !== undefined) { totalCredits += Number(balance.credits); priced += 1; }
    }
    let status = has ? health.status : 'empty';
    if (has && health.status === 'cooldown') status = 'cooldown';
    if (has && (balance?.credits === 0 || health.status === 'exhausted')) status = 'exhausted';
    if (has && balance?.credits > 0 && balance.credits <= t.critical && status === 'available') status = 'critical';
    else if (has && balance?.credits > 0 && balance.credits <= t.low && status === 'available') status = 'low';
    if (health.active && status === 'available') status = 'active';
    const storedMask = maskKey(storedKeyAt(db, slot, env));
    keyRows.push({
      slot,
      configured: has,
      enabled: has ? configuredKeys.find((k) => k.slot === slot)?.enabled !== false : false,
      status,
      active: Boolean(health.active),
      key_masked: storedMask,
      credits: balance?.credits ?? null,
      balance_at: balance?.fetched_at ?? null,
      balance_cache: balance?.cache ?? 'none',
      last_error: readSetting(db, slotLastError(slot)) || health.last_error || null,
      last_ok_at: health.last_ok_at || null,
      last_used_at: health.last_used_at || null,
      cooldown_until: health.cooldown_until || null,
    });
  }

  const statuses = keyRows.filter((k) => k.configured).map((k) => k.status);
  summary.healthy = statuses.filter((s) => ['active', 'available', 'low', 'critical'].includes(s)).length;
  summary.low = statuses.filter((s) => s === 'low' || s === 'critical').length;
  summary.exhausted = statuses.filter((s) => s === 'exhausted').length;
  summary.invalid = statuses.filter((s) => s === 'invalid').length;
  summary.cooldown = statuses.filter((s) => s === 'cooldown').length;
  summary.disabled = statuses.filter((s) => s === 'disabled').length;
  summary.total_credits = priced ? totalCredits : null;
  const rot = snapshot();
  summary.current_slot = rot.current || null;
  summary.requests = rot.requests || 0;
  summary.failovers = rot.failovers || 0;
  summary.last_ok_at = rot.last_ok_at || null;

  const balance = await getBalance(db, { env, fetchImpl });
  const level = creditLevel(balance.credits, t);
  const lowFlag = balance.credits !== null && balance.credits !== undefined && balance.credits > 0 && balance.credits <= t.low;
  const criticalFlag = balance.credits !== null && balance.credits !== undefined
    && (balance.credits <= 0 || balance.credits <= t.critical);
  const lastCheckOk = Number(readSetting(db, K.lastCheckOk)) || null;
  const lastCheckAt = Number(readSetting(db, K.lastCheckAt)) || null;
  const lastCheckStatus = readSetting(db, K.lastCheckStatus) || null;
  const lastError = readSetting(db, K.lastError) || null;

  const out = {
    configured: Boolean(key),
    enabled: source === 'admin' ? enabledSetting !== '0' : Boolean(key),
    source,
    key_masked: maskKey(key),
    encryption_ready: secretKeyConfigured(env),
    thresholds: t,
    balance: {
      credits: balance.credits,
      fetched_at: balance.fetched_at,
      cache: balance.cache,
      level,
      low: lowFlag,
      critical: criticalFlag,
      error: balance.error || null,
      code: balance.code || null,
    },
    last_check: { at: lastCheckAt, ok_at: lastCheckOk, status: lastCheckStatus },
    last_request: {
      at: rot.lastRequestAt ?? null,
      code: rot.lastRequestCode ?? null,
      status: rot.lastRequestStatus ?? null,
      scope: 'since this server started',
    },
    last_error: lastError,
    summary,
    warnings: [],
  };
  if (keys) out.keys = keyRows;

  if (!out.encryption_ready && source !== 'env') {
    out.warnings.push('BACKUP_ENCRYPTION_KEY is not set on the server. A key cannot be saved from this panel until it is added.');
  }
  if (!key) out.warnings.push('No ScrapeCreators API key is configured. Creator Studio cannot load live data.');
  if (summary.configured > 0 && summary.healthy === 0) out.warnings.push('None of the saved keys can serve a request right now. Creator Studio will report the data as unavailable.');
  if (summary.exhausted > 0) out.warnings.push(`${summary.exhausted} key(s) are out of credits. Requests move to the next healthy key automatically.`);
  if (summary.invalid > 0) out.warnings.push(`${summary.invalid} key(s) were rejected by the provider (HTTP 401). Save a valid key for those slots.`);
  if (balance.credits === 0) out.warnings.push('This API key has 0 credits. Profile requests will fail with HTTP 402. Add credits to the ScrapeCreators account or save a different funded key.');
  else if (criticalFlag) out.warnings.push(`Credits are critical: ${balance.credits} left (critical threshold ${t.critical}). Add credits or save a new key soon.`);
  else if (lowFlag) out.warnings.push(`Credits are low: ${balance.credits} left (low threshold ${t.low}).`);
  if (balance.code === 'CREDITS') out.warnings.push('The provider returned HTTP 402 (payment required). The account needs more credits or a different funded key.');
  if (lastError && !balance.error) out.warnings.push(lastError);
  if (usage) out.daily_usage = await getDailyUsage(db, { env, fetchImpl });
  return out;
}

export { activeKey };
