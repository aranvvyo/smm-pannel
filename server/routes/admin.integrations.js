import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAdmin, logSecurity, clientIp } from '../middleware/auth.js';
import {
  adminStatus, saveKey, setEnabled, setThresholds, testConnection, getBalance, getDailyUsage, maskKey,
} from '../lib/studioProviderAdmin.js';

// Admin → Settings → Integrations → ScrapeCreators API.
//
// The API key is write-only: it is accepted on PUT /key, validated first, stored
// encrypted and never returned. Every response comes from adminStatus(), which
// contains only a masked value. Admin-only (the same requireAdmin gate as every
// other admin router).
const r = Router();
r.use(requireAdmin);

const audit = (req, action, detail) => {
  try { logSecurity(req.user.id, req.user.email, action, clientIp(req), detail || null); } catch { /* best effort */ }
};

function fail(res, err) {
  if (err?.status && err.status < 500) return res.status(err.status).json({ error: err.message });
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

r.get('/', async (req, res) => {
  try { return res.json(await adminStatus(getDb())); } catch (err) { return fail(res, err); }
});

r.put('/key', async (req, res) => {
  try {
    const out = await saveKey(getDb(), req.body?.key);
    audit(req, 'scrapecreators_key_updated', `masked=${maskKey(String(req.body?.key || '').trim())}`);
    return res.json({ ok: true, ...out, ...(await adminStatus(getDb())) });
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
    return res.json({ ok: true, changed, ...(await adminStatus(getDb(), { usage: false })) });
  } catch (err) { return fail(res, err); }
});

r.post('/test', async (req, res) => {
  try {
    const wait = throttled(`test:${req.user.id}`);
    if (wait) return res.status(429).json({ error: `Wait ${wait} seconds before testing again.` });
    const out = await testConnection(getDb());
    audit(req, 'scrapecreators_test', out.ok ? `ok credits=${out.credits}` : `fail ${out.code}`);
    return res.json({ ...out, ...(await adminStatus(getDb(), { usage: false })) });
  } catch (err) { return fail(res, err); }
});

r.post('/balance/refresh', async (req, res) => {
  try {
    const balance = await getBalance(getDb(), { force: true });
    const usage = await getDailyUsage(getDb(), { force: false });
    return res.json({ ok: true, balance, usage, ...(await adminStatus(getDb(), { usage: false })) });
  } catch (err) { return fail(res, err); }
});

export default r;
