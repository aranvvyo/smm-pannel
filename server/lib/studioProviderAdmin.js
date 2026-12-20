// Admin management of the ScrapeCreators integration.
//
//  * The key is write-only. It is stored encrypted with secretBox.js
//    (BACKUP_ENCRYPTION_KEY from the environment) and is never returned.
//  * A replacement key is tested against GET /v1/account/credit-balance (free)
//    before it is saved. A failed test keeps the previous key untouched.
//  * All writes happen in one transaction (BEGIN/COMMIT), so a failure never
//    leaves a half-saved configuration.
//  * Balance and daily usage come from the official account endpoints and are
//    cached: balance 10 minutes, daily usage 1 hour. Checking is free of credits,
//    but the cache still avoids pointless calls.
//  * Error text never contains the key: studioHttp.js builds generic messages.

import { encryptSecret, readSecret, secretKeyConfigured } from './secretBox.js';
import { getJson } from './studioHttp.js';
import {
  activeKey, configureProvider, providerEnabled, providerState,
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

function readJsonSetting(db, key) {
  try { return JSON.parse(readSetting(db, key) || 'null'); } catch { return null; }
}

export function maskKey(key) {
  const text = String(key || '');
  if (!text) return null;
  const tail = text.slice(-4);
  return `••••••••${tail}`;
}

// The stored key, decrypted. Never exported outside this module's status builders.
function storedKey(db, env) {
  const enc = readSetting(db, K.keyEnc);
  if (!enc) return '';
  try { return String(readSecret(enc, env) || '').trim(); } catch { return ''; }
}

export function effectiveKey(db, env = process.env) {
  return storedKey(db, env) || String(env.SCRAPECREATORS_API_KEY || '').trim();
}

export function keySource(db, env = process.env) {
  if (storedKey(db, env)) return 'admin';
  return String(env.SCRAPECREATORS_API_KEY || '').trim() ? 'env' : 'none';
}

// Push the saved configuration into the runtime the adapters read.
export function applyRuntime(db, env = process.env) {
  const key = storedKey(db, env);
  const enabledSetting = readSetting(db, K.enabled);
  return configureProvider({
    key,
    enabled: key ? enabledSetting !== '0' : true,
    source: key ? 'admin' : (String(env.SCRAPECREATORS_API_KEY || '').trim() ? 'env' : 'none'),
  });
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

// Test one key (saved or proposed) without writing anything.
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

// Replace the key. Validates first; writes only when the new key works.
export async function saveKey(db, rawKey, { env = process.env, fetchImpl } = {}) {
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
  const check = await testKey(key, { fetchImpl });
  if (!check.ok) {
    const e = new Error(`${check.message} The previous key stays active.`);
    e.status = 400;
    e.code = check.code;
    throw e;
  }
  const previous = readSetting(db, K.keyEnc);
  const previousEnabled = readSetting(db, K.enabled);
  const enc = encryptSecret(key, env);
  saveAll(db, {
    [K.keyEnc]: enc,
    [K.enabled]: '1',
    [K.lastCheckAt]: Date.now(),
    [K.lastCheckOk]: Date.now(),
    [K.lastCheckStatus]: 'ok',
    [K.lastError]: '',
    [K.balance]: JSON.stringify({ credits: check.credits, at: Date.now() }),
  });
  // If applying the runtime state failed for any reason, put the old values back.
  try {
    applyRuntime(db, env);
  } catch (err) {
    saveAll(db, {
      [K.keyEnc]: previous ?? '',
      [K.enabled]: previousEnabled ?? '1',
    });
    applyRuntime(db, env);
    throw err;
  }
  return { ok: true, credits: check.credits, warning: check.credits <= 0 ? 'This key is valid but has 0 credits. Profile requests will fail until it is topped up.' : null };
}

export function setEnabled(db, enabled, env = process.env) {
  if (!storedKey(db, env)) {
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
    // Show the last known value when the call fails, marked as old.
    if (cached && cached.credits !== null && cached.credits !== undefined) {
      return { credits: Number(cached.credits), fetched_at: Number(cached.at), cache: 'stale', error: safeMessage(err), code: err?.code || 'PROVIDER' };
    }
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
    const url = `${API}${USAGE_ENDPOINT}`;
    const data = await getJson(url, { headers: { 'x-api-key': key }, retries: 1, fetchImpl });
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

// Run the balance check used by the "Test connection" button and record it.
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

// Everything the admin panel shows. Contains no key and no ciphertext.
export async function adminStatus(db, { env = process.env, fetchImpl, usage = true } = {}) {
  const key = effectiveKey(db, env);
  const source = keySource(db, env);
  const enabledSetting = readSetting(db, K.enabled);
  const t = thresholds(db);
  const balance = await getBalance(db, { env, fetchImpl });
  const state = providerState();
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
      at: state.lastRequestAt,
      code: state.lastRequestCode,
      status: state.lastRequestStatus,
      scope: 'since this server started',
    },
    last_error: lastError,
    warnings: [],
  };
  if (!out.encryption_ready && source !== 'env') {
    out.warnings.push('BACKUP_ENCRYPTION_KEY is not set on the server. A key cannot be saved from this panel until it is added.');
  }
  if (!key) out.warnings.push('No ScrapeCreators API key is configured. Creator Studio cannot load live data.');
  if (balance.credits === 0) out.warnings.push('This API key has 0 credits. Profile requests will fail with HTTP 402. Add credits to the ScrapeCreators account or save a different funded key.');
  else if (criticalFlag) out.warnings.push(`Credits are critical: ${balance.credits} left (critical threshold ${t.critical}). Add credits or save a new key soon.`);
  else if (lowFlag) out.warnings.push(`Credits are low: ${balance.credits} left (low threshold ${t.low}).`);
  if (balance.code === 'CREDITS') out.warnings.push('The provider returned HTTP 402 (payment required). The account needs more credits or a different funded key.');
  if (lastError && !balance.error) out.warnings.push(lastError);
  if (usage) out.daily_usage = await getDailyUsage(db, { env, fetchImpl });
  return out;
}

export { activeKey, providerEnabled };
