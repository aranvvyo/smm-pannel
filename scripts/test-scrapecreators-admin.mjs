// ScrapeCreators admin key management tests. No real network: fetch is stubbed.
// Covers encryption at rest, masked output, replacement-key validation, keeping
// the old key on failure, balance caching, thresholds, 402 handling and the
// on/off switch that Creator Studio reads.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  K, adminStatus, saveKey, setEnabled, setThresholds, testConnection, getBalance, getDailyUsage,
  effectiveKey, keySource, maskKey,
} from '../server/lib/studioProviderAdmin.js';
import { configureProvider, providerState, recordProviderRequest } from '../server/lib/studioProvider.js';
import { providerAvailable } from '../server/lib/studioScrapeCreators.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(path.join(here, '..', 'server', 'schema.sql'), 'utf8');
const ENV = { BACKUP_ENCRYPTION_KEY: 'sc-admin-test-key-0123456789-abcdefghijkl' };
const OLD_KEY = 'old-key-AAAA1111BBBB2222CCCC';
const NEW_KEY = 'new-key-DDDD3333EEEE4444FFFF';

let passed = 0;
const failures = [];
async function t(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok ${name}`); }
  catch (e) { failures.push(name); console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').slice(0, 5).join(' | ')}`); }
}

const newDb = () => { const db = new DatabaseSync(':memory:'); db.exec(SCHEMA); return db; };
const res = (status, body = {}, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => body,
});
const stub = (handler) => {
  const calls = [];
  const f = async (url, init) => { calls.push({ url: String(url), init }); return handler(String(url), init); };
  f.calls = calls;
  return f;
};
const balanceOk = (n) => stub(async () => res(200, { success: true, creditCount: n }));
const reset = () => configureProvider({ key: '', enabled: true, source: 'none' });

console.log('ScrapeCreators admin');

await t('saves a valid key encrypted, masked and active at once', async () => {
  reset();
  const db = newDb();
  const fetchImpl = balanceOk(42);
  const out = await saveKey(db, OLD_KEY, { env: ENV, fetchImpl });
  assert.equal(out.ok, true);
  const stored = db.prepare('SELECT value FROM settings WHERE key=?').get(K.keyEnc).value;
  assert.ok(stored.startsWith('enc:v1:'), 'stored value must be encrypted');
  assert.ok(!stored.includes(OLD_KEY), 'plaintext key must not be in the database');
  assert.equal(effectiveKey(db, ENV), OLD_KEY);
  assert.equal(keySource(db, ENV), 'admin');
  assert.equal(providerAvailable(), true);
  const st = await adminStatus(db, { env: ENV, fetchImpl });
  assert.equal(st.key_masked, maskKey(OLD_KEY));
  assert.ok(!JSON.stringify(st).includes(OLD_KEY), 'status must not leak the key');
  assert.ok(!JSON.stringify(st).includes(stored), 'status must not leak the ciphertext');
  assert.equal(st.balance.credits, 42);
  assert.equal(st.balance.level, 'ok');
});

await t('rejects an invalid replacement key and keeps the old one', async () => {
  reset();
  const db = newDb();
  await saveKey(db, OLD_KEY, { env: ENV, fetchImpl: balanceOk(30) });
  const before = db.prepare('SELECT value FROM settings WHERE key=?').get(K.keyEnc).value;
  const bad = stub(async () => res(401, { success: false, message: 'Invalid API key' }));
  let err;
  try { await saveKey(db, NEW_KEY, { env: ENV, fetchImpl: bad }); } catch (e) { err = e; }
  assert.ok(err, 'save must fail');
  assert.equal(err.status, 400);
  assert.match(err.message, /previous key stays active/i);
  const after = db.prepare('SELECT value FROM settings WHERE key=?').get(K.keyEnc).value;
  assert.equal(after, before, 'old key must not change');
  assert.equal(effectiveKey(db, ENV), OLD_KEY);
  assert.equal(providerAvailable(), true);
});

await t('does not retry invalid credentials', async () => {
  reset();
  const db = newDb();
  const bad = stub(async () => res(401, { success: false }));
  await saveKey(db, OLD_KEY, { env: ENV, fetchImpl: balanceOk(10) });
  await saveKey(db, NEW_KEY, { env: ENV, fetchImpl: bad }).catch(() => {});
  assert.equal(bad.calls.length, 1, 'one 401 must not be retried');
});

await t('a valid key with 0 credits saves with a clear warning', async () => {
  reset();
  const db = newDb();
  const out = await saveKey(db, NEW_KEY, { env: ENV, fetchImpl: balanceOk(0) });
  assert.match(out.warning, /0 credits/);
  const st = await adminStatus(db, { env: ENV, fetchImpl: balanceOk(0) });
  assert.equal(st.balance.credits, 0);
  assert.equal(st.balance.level, 'zero');
  assert.ok(st.warnings.some((w) => /0 credits/.test(w)));
  assert.ok(st.warnings.some((w) => /HTTP 402/.test(w) || /more credits/i.test(w)));
});

await t('HTTP 402 from the provider is reported as exhausted credits', async () => {
  reset();
  const db = newDb();
  const pay = stub(async () => res(402, { success: false, message: 'Payment required' }));
  await saveKey(db, OLD_KEY, { env: ENV, fetchImpl: balanceOk(9) });
  const bal = await getBalance(db, { env: ENV, fetchImpl: pay, force: true });
  assert.equal(bal.cache, 'stale');
  assert.equal(bal.credits, 9, 'last known balance stays visible, marked stale');
  assert.equal(bal.code, 'CREDITS');
  assert.match(bal.error, /no credits left/i);
  const st = await adminStatus(db, { env: ENV, fetchImpl: pay });
  assert.ok(st.warnings.some((w) => /payment required/i.test(w)));
});

await t('balance is cached and not re-fetched inside the TTL', async () => {
  reset();
  const db = newDb();
  const fetchImpl = balanceOk(77);
  await saveKey(db, OLD_KEY, { env: ENV, fetchImpl });
  const before = fetchImpl.calls.length;
  const a = await getBalance(db, { env: ENV, fetchImpl });
  const b = await getBalance(db, { env: ENV, fetchImpl });
  assert.equal(fetchImpl.calls.length, before, 'cached reads must not call the provider');
  assert.equal(a.cache, 'hit');
  assert.equal(b.credits, 77);
  const forced = await getBalance(db, { env: ENV, fetchImpl, force: true });
  assert.equal(forced.cache, 'live');
  assert.equal(fetchImpl.calls.length, before + 1);
});

await t('configurable thresholds flag low and critical balances', async () => {
  reset();
  const db = newDb();
  await saveKey(db, OLD_KEY, { env: ENV, fetchImpl: balanceOk(80) });
  setThresholds(db, { low: 100, critical: 10 });
  let st = await adminStatus(db, { env: ENV, fetchImpl: balanceOk(80), usage: false });
  assert.equal(st.balance.level, 'low');
  assert.equal(st.balance.critical, false);
  // The 10-minute cache holds the old value; the balance row is what the panel reads.
  db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(K.balance, JSON.stringify({ credits: 8, at: Date.now() }));
  st = await adminStatus(db, { env: ENV, fetchImpl: balanceOk(8), usage: false });
  assert.equal(st.balance.level, 'critical');
  assert.ok(st.warnings.some((w) => /critical/i.test(w)));
  assert.throws(() => setThresholds(db, { low: -1 }), /0 or more/);
});

await t('the on/off switch stops Creator Studio from using the provider', async () => {
  reset();
  const db = newDb();
  await saveKey(db, OLD_KEY, { env: ENV, fetchImpl: balanceOk(50) });
  assert.equal(providerAvailable(), true);
  setEnabled(db, false, ENV);
  assert.equal(providerAvailable(), false);
  setEnabled(db, true, ENV);
  assert.equal(providerAvailable(), true);
  assert.equal(providerState().source, 'admin');
});

await t('test connection records the check and the last provider request', async () => {
  reset();
  const db = newDb();
  await saveKey(db, OLD_KEY, { env: ENV, fetchImpl: balanceOk(12) });
  const out = await testConnection(db, { env: ENV, fetchImpl: balanceOk(12) });
  assert.equal(out.ok, true);
  assert.equal(out.credits, 12);
  recordProviderRequest(null, 200);
  const st = await adminStatus(db, { env: ENV, fetchImpl: balanceOk(12) });
  assert.ok(st.last_check.at > 0);
  assert.equal(st.last_check.status, 'ok');
  assert.ok(st.last_request.at > 0);
  assert.equal(st.last_request.scope, 'since this server started');
});

await t('daily usage is parsed from the official endpoint and cached', async () => {
  reset();
  const db = newDb();
  const usage = stub(async () => res(200, [
    { usage_date: '2026-04-14T00:00:00.000Z', total_credits: '47', request_count: '47' },
    { usage_date: '2026-04-15T00:00:00.000Z', total_credits: '3', request_count: '3' },
  ]));
  await saveKey(db, OLD_KEY, { env: ENV, fetchImpl: balanceOk(40) });
  const a = await getDailyUsage(db, { env: ENV, fetchImpl: usage });
  assert.equal(a.days.length, 2);
  assert.equal(a.days[1].credits, 3);
  assert.equal(a.days[1].requests, 3);
  const b = await getDailyUsage(db, { env: ENV, fetchImpl: usage });
  assert.equal(b.cache, 'hit');
  assert.equal(usage.calls.length, 1);
});

await t('refuses to save without the server encryption key', async () => {
  reset();
  const db = newDb();
  let err;
  try { await saveKey(db, OLD_KEY, { env: {}, fetchImpl: balanceOk(5) }); } catch (e) { err = e; }
  assert.ok(err);
  assert.match(err.message, /BACKUP_ENCRYPTION_KEY/);
  assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(K.keyEnc), undefined);
});

await t('falls back to the environment key when the panel has none', async () => {
  reset();
  const db = newDb();
  configureProvider({ key: '', enabled: true, source: 'none' });
  const saved = process.env.SCRAPECREATORS_API_KEY;
  process.env.SCRAPECREATORS_API_KEY = 'env-key-1234567890';
  try {
    assert.equal(keySource(db), 'env');
    assert.equal(providerAvailable(), true);
  } finally {
    if (saved === undefined) delete process.env.SCRAPECREATORS_API_KEY; else process.env.SCRAPECREATORS_API_KEY = saved;
  }
});

console.log(`\nScrapeCreators admin: ${passed} passed, ${failures.length} failed`);
if (failures.length) process.exitCode = 1;
