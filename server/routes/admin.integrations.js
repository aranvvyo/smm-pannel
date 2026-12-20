import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAdmin, logSecurity, clientIp } from '../middleware/auth.js';
import {
  adminStatus, saveKey, deleteKey, setKeyEnabled, setEnabled, setThresholds,
  testConnection, testSlot, testAllSlots, getSlotBalance, getBalance, getDailyUsage, maskKey,
} from '../lib/studioProviderAdmin.js';
import { MAX_KEYS, clearKeyHealth } from '../lib/studioProvider.js';

// Admin → Settings → Integrations → ScrapeCreators API.
//
// Up to five API keys. Every key is write-only: accepted on PUT /keys/:slot,
// validated first, stored encrypted and never returned. Every response comes
// from adminStatus(), which contains only masked values. Admin-only.
const r = Router();
r.use(requireAdmin);

const audit = (req, action, detail) => {
  try { logSecurity(req.user.id, req.user.email, action, clientIp(req), detail || null); } catch { /* best effort */ }
};

function fail(res, err) {
  if (err?.status && err.status < 500) return res.status(err.status).json({ error: err.message, code: err.code });
  // Our own message only. It never carries the key or the request URL.
  console.error('[scrapecreators] admin request failed:', String(err?.message || 'unknown').slice(0, 120));
  return res.status(500).json({ error: 'The ScrapeCreators settings request failed. See server logs.' });
}

// 15 seconds between connection tests, so a double click cannot spend a call.
const tests = new Map();
function throttled(key) {
  const now = Date.now();
  const last = tests.get(key) || 0;
  if (now - last < 15_000) return Math.ceil((15_000 - (now - last)) / 1000);
  tests.set(key, now);
  return 0;
}

const slotOf = (req) => Number(req.params.slot);
const checkSlot = (res, slot) => {
  if (!Number.isInteger(slot) || slot < 1 || slot > MAX_KEYS) {
    res.status(400).json({ error: `Choose an API key slot between 1 and ${MAX_KEYS}.` });
    return false;
  }
  return true;
};
const status = (db, opts) => adminStatus(db, opts);

r.get('/', async (req, res) => {
  try { return res.json(await status(getDb())); } catch (err) { return fail(res, err); }
});

// Legacy single-key route: writes slot 1.
r.put('/key', async (req, res) => {
  try {
    const out = await saveKey(getDb(), req.body?.key, { slot: 1 });
    audit(req, 'scrapecreators_key_updated', `slot=1 masked=${maskKey(String(req.body?.key || '').trim())}`);
    return res.json({ ok: true, ...out, ...(await status(getDb())) });
  } catch (err) { return fail(res, err); }
});

// Save or replace one key slot.
r.put('/keys/:slot', async (req, res) => {
  const slot = slotOf(req);
  if (!checkSlot(res, slot)) return undefined;
  try {
    const out = await saveKey(getDb(), req.body?.key, { slot });
    audit(req, 'scrapecreators_key_updated', `slot=${slot} masked=${maskKey(String(req.body?.key || '').trim())}`);
    return res.json({ ok: true, ...out, ...(await status(getDb())) });
  } catch (err) { return fail(res, err); }
});

r.delete('/keys/:slot', async (req, res) => {
  const slot = slotOf(req);
  if (!checkSlot(res, slot)) return undefined;
  try {
    deleteKey(getDb(), slot);
    audit(req, 'scrapecreators_key_removed', `slot=${slot}`);
    return res.json({ ok: true, ...(await status(getDb())) });
  } catch (err) { return fail(res, err); }
});

r.put('/keys/:slot/enabled', async (req, res) => {
  const slot = slotOf(req);
  if (!checkSlot(res, slot)) return undefined;
  try {
    const out = setKeyEnabled(getDb(), slot, Boolean(req.body?.enabled));
    audit(req, 'scrapecreators_key_toggled', `slot=${slot} enabled=${out.enabled}`);
    return res.json({ ok: true, ...(await status(getDb(), { usage: false })) });
  } catch (err) { return fail(res, err); }
});

// Test one saved key. A successful test clears an invalid/cooldown mark; a
// failed one is recorded and the key stays out of the rotation.
r.post('/keys/:slot/test', async (req, res) => {
  const slot = slotOf(req);
  if (!checkSlot(res, slot)) return undefined;
  try {
    const wait = throttled(`test:${req.user.id}:${slot}`);
    if (wait) return res.status(429).json({ error: `Wait ${wait} seconds before testing again.` });
    const out = await testSlot(getDb(), slot);
    audit(req, 'scrapecreators_key_tested', `slot=${slot} ${out.ok ? 'ok' : out.code}`);
    return res.json({ ...out, ...(await status(getDb(), { usage: false })) });
  } catch (err) { return fail(res, err); }
});

// Test every configured key, one after another.
r.post('/test-all', async (req, res) => {
  try {
    const wait = throttled(`testall:${req.user.id}`);
    if (wait) return res.status(429).json({ error: `Wait ${wait} seconds before testing again.` });
    const out = await testAllSlots(getDb());
    audit(req, 'scrapecreators_test_all', out.results.map((x) => `${x.slot}:${x.ok ? 'ok' : x.code}`).join(','));
    return res.json({ ...out, ...(await status(getDb(), { usage: false })) });
  } catch (err) { return fail(res, err); }
});

r.put('/settings', async (req, res) => {
  try {
    const body = req.body || {};
    let changed = 0;
    if (body.enabled !== undefined) {
      setEnabled(getDb(), Boolean(body.enabled));
      audit(req, 'scrapecreators_enabled_changed', Boolean(body.enabled) ? 'enabled' : 'disabled');
      changed += 1;
    }
    if (body.low_credit_threshold !== undefined || body.critical_credit_threshold !== undefined) {
      setThresholds(getDb(), { low: body.low_credit_threshold, critical: body.critical_credit_threshold });
      audit(req, 'scrapecreators_thresholds_changed', null);
      changed += 1;
    }
    return res.json({ ok: true, changed, ...(await status(getDb(), { usage: false })) });
  } catch (err) { return fail(res, err); }
});

r.post('/test', async (req, res) => {
  try {
    const wait = throttled(`test:${req.user.id}`);
    if (wait) return res.status(429).json({ error: `Wait ${wait} seconds before testing again.` });
    const out = await testConnection(getDb());
    audit(req, 'scrapecreators_test', out.ok ? `ok credits=${out.credits}` : `fail ${out.code}`);
    return res.json({ ...out, ...(await status(getDb(), { usage: false })) });
  } catch (err) { return fail(res, err); }
});

// Refresh the cached balance of every configured key (free account endpoint).
r.post('/balance/refresh', async (req, res) => {
  try {
    const db = getDb();
    for (let slot = 1; slot <= MAX_KEYS; slot++) {
      await getSlotBalance(db, slot, { force: true });
    }
    const balance = await getBalance(db, { force: true });
    const usage = await getDailyUsage(db, { force: false });
    return res.json({ ok: true, balance, usage, ...(await status(db, { usage: false })) });
  } catch (err) { return fail(res, err); }
});

// Manual "mark available" for a cooling-down key. An invalid key is never
// cleared here: only a real test with the provider can clear it.
r.post('/keys/:slot/recheck', async (req, res) => {
  const slot = slotOf(req);
  if (!checkSlot(res, slot)) return undefined;
  try {
    const db = getDb();
    const st = await status(db, { usage: false });
    const row = (st.keys || []).find((k) => k.slot === slot);
    if (!row?.configured) return res.status(400).json({ error: `No key saved in slot ${slot}.` });
    if (row.status === 'invalid') return res.status(400).json({ error: 'This key was rejected by the provider. Test it or save a valid key first.' });
    clearKeyHealth(slot, 'available');
    audit(req, 'scrapecreators_key_rechecked', `slot=${slot}`);
    return res.json({ ok: true, ...(await status(db, { usage: false })) });
  } catch (err) { return fail(res, err); }
});

export default r;
