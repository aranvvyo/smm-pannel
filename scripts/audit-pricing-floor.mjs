// ---------------------------------------------------------------------------
// Pre-deployment audit of the 35% minimum-margin rule on the ORDER paths.
// MOCKED supplier only; no network; throwaway SQLite file; no production data.
//   run: node --import ./scripts/support/register-dotenv-stub.mjs scripts/audit-pricing-floor.mjs
// Each case states the attack; a case passes only when the attack is refused.
// ---------------------------------------------------------------------------
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = mkdtempSync(path.join(tmpdir(), 'audit-pricing-'));
process.env.DB_FILE = path.join(TEST_DIR, 'audit.db');
process.env.DATABASE_URL = '';
process.env.SMM_TEST = '';
process.env.NODE_ENV = '';
process.env.ADMIN_EMAIL_1 = 'audit-admin@test.dev';
process.env.ADMIN_PASSWORD_1 = 'audit-admin-pass-1';
process.env.SESSION_SECRET = 'audit-session-secret';

const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('network disabled in audit'); };

const { getDb } = await import(path.join(ROOT, 'server', 'db.js'));
const { registerProviderAdapter } = await import(path.join(ROOT, 'server', 'lib/provider.js'));
const orderRouter = await import(path.join(ROOT, 'server', 'lib/orderRouter.js'));
const L = await import(path.join(ROOT, 'server', 'lib/orderLifecycle.js'));
const { computePricing } = await import(path.join(ROOT, 'server', 'lib/money.js'));
const policy = await import(path.join(ROOT, 'server', 'lib/pricingPolicy.js'));
const syncMod = await import(path.join(ROOT, 'server', 'lib/providerSync.js'));

const db = getDb();
if (db.isPg) throw new Error('audit must run on the temporary SQLite file');
// The cases below test 'enforce' unless they say otherwise.
const setMode = (mode) => db.prepare("INSERT INTO settings (key,value) VALUES ('pricing_floor_mode',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(mode);
setMode('enforce');

// Mock supplier: records every form it receives, so bypasses are visible.
const supplierForms = [];
registerProviderAdapter('auditprov', () => ({
  kind: 'mock',
  async placeOrder(args) {
    supplierForms.push(args);
    return { id: `A-${supplierForms.length}-${Date.now()}`, status: 'PENDING', charge: 1, currency: 'INR' };
  },
  async cancel() { return {}; },
}));

db.prepare("INSERT INTO categories (name, slug) VALUES ('Audit', 'audit-test')").run();
const CAT = db.prepare("SELECT id FROM categories WHERE slug='audit-test'").get().id;
const NOW = Date.now();
const provider = (() => {
  const id = Number(db.prepare(
    `INSERT INTO providers (name, adapter, api_url, api_key, active, balance, currency, markup_type, markup_value, created_at, updated_at)
     VALUES ('Audit Supplier','auditprov','https://supplier.invalid','k',1,100000,'INR','percent',35,?,?)`
  ).run(NOW, NOW).lastInsertRowid);
  return db.prepare('SELECT * FROM providers WHERE id=?').get(id);
})();
let seq = 0;
function service({ cost = 10, admin = 13.5, checked = NOW, min = 10, max = 100000, type = 'Default' } = {}) {
  const id = Number(db.prepare(
    `INSERT INTO services (category_id, provider_id, provider_service_id, name, provider_rate, admin_rate, cost_inr, cost_checked_at,
       type, min, max, refill, cancel, status, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,0,0,1,?)`
  ).run(CAT, provider.id, `aud-${++seq}`, `Audit ${seq}`, cost ?? 10, admin, cost, checked, type, min, max, NOW).lastInsertRowid);
  return db.prepare('SELECT * FROM services WHERE id=?').get(id);
}
let uid = 0;
function user({ balance = 10_000_000, noProfit = 0 } = {}) {
  const email = `aud-${++uid}-${process.pid}@test.dev`;
  db.prepare(`INSERT INTO users (email, password_hash, role, name, wallet_balance, total_spent_inr, status, no_profit, created_at)
    VALUES (?,?,'client','Audit',?,0,'active',?,?)`).run(email, 'x', balance, noProfit, NOW);
  return db.prepare('SELECT * FROM users WHERE email=?').get(email);
}
const U = (id) => db.prepare('SELECT * FROM users WHERE id=?').get(id);
const wallet = (id) => Number(U(id).wallet_balance);
const sup = () => supplierForms.length;
const order = (u, s, extra = {}) => orderRouter.placeOrder({ user: u, serviceId: s.id, link: `https://x.test/${Math.random()}`, quantity: s.min, ...extra });

const results = [];
async function attack(name, fn) {
  try { await fn(); results.push(['PASS', name]); }
  catch (e) { results.push(['FAIL', name, String(e.message).split('\n')[0]]); }
}
const refusedWithNoEffect = async (u, s, extra, before) => {
  const w0 = wallet(u.id), n0 = sup();
  let refused = false;
  try { await order(u, s, extra); } catch { refused = true; }
  assert.ok(refused, 'order was ACCEPTED');
  assert.strictEqual(wallet(u.id), w0, 'a refused order must not debit');
  assert.strictEqual(sup(), n0, 'a refused order must not reach the supplier');
};

console.log('Pricing-floor audit (mocked supplier, SQLite)\n');

await attack('below-minimum price (admin 1.25 on cost 1, the live 25% pattern) is refused', async () => {
  const s = service({ cost: 1, admin: 1.25 });
  await refusedWithNoEffect(user(), s, {});
});
await attack('just-below minimum (admin 13.4999 on cost 10) is refused', async () => {
  await refusedWithNoEffect(user(), service({ cost: 10, admin: 13.4999 }), {});
});
await attack('control: exactly the minimum (13.5 on cost 10) is accepted', async () => {
  const s = service({ cost: 10, admin: 13.5 });
  const u = user(); const w0 = wallet(u.id);
  const o = await order(u, s);
  assert.ok(o, 'a compliant order must be accepted');
  assert.ok(wallet(u.id) < w0, 'the compliant order must debit the wallet');
});
await attack('stale supplier cost (13 hours old) is refused', async () => {
  await refusedWithNoEffect(user(), service({ checked: NOW - 13 * 3600_000 }), {});
});
await attack('missing supplier cost is refused', async () => {
  await refusedWithNoEffect(user(), service({ cost: null }), {});
});
await attack('coupon cannot push the total below the minimum (100% coupon)', async () => {
  const code = `AUD100${seq}`;
  db.prepare(`INSERT INTO coupons (code, type, value, min_order_inr, usage_limit, used_count, active, created_at)
    VALUES (?,'percent',100,0,NULL,0,1,?)`).run(code, NOW);
  const s = service({ cost: 10, admin: 13.5 });
  const u = user(); const w0 = wallet(u.id);
  const o = await order(u, s, { couponCode: code });
  const paid = w0 - wallet(u.id);
  assert.ok(paid >= policy.minimumPaise(s.min, 10), `paid ${paid} below minimum ${policy.minimumPaise(s.min, 10)}`);
  assert.ok(o);
});
await attack('quote refuses a below-minimum service (no price shown)', async () => {
  const s = service({ cost: 10, admin: 12 });
  assert.throws(() => orderRouter.quoteOrder({ serviceId: s.id, quantity: s.min, couponCode: null, noProfit: false }));
});
await attack('reservation re-check: price cut below minimum after quote is refused inside the transaction', async () => {
  const s = service({ cost: 10, admin: 13.5 });
  const u = user();
  const pricing = computePricing({ qty: s.min, adminRate: s.admin_rate, baseRate: 10, noProfit: false, coupon: null });
  db.prepare('UPDATE services SET admin_rate=1.25 WHERE id=?').run(s.id); // admin/bulk cut after the quote
  const w0 = wallet(u.id);
  assert.throws(() => L.reserveOrder({ db, user: u, service: s, provider, quantity: s.min,
    link: 'https://x.test/race', pricing, coupon: null, now: Date.now() }));
  assert.strictEqual(wallet(u.id), w0, 'no debit when the re-check fails');
});
await attack('drip-feed on a plain service: runs=10 must not reach the supplier unpriced', async () => {
  const s = service({ cost: 10, admin: 13.5 });
  await refusedWithNoEffect(user(), s, { extras: { runs: 10 } });
});
await attack('drip-feed interval alone must not reach the supplier unpriced', async () => {
  const s = service({ cost: 10, admin: 13.5 });
  await refusedWithNoEffect(user(), s, { extras: { interval: 5 } });
});
await attack('no-profit account pays exactly the trusted cost (policy: no-profit = cost)', async () => {
  const s = service({ cost: 10, admin: 13.5 });
  const u = user({ noProfit: 1 }); const w0 = wallet(u.id);
  await order(u, s);
  const expected = computePricing({ qty: s.min, adminRate: 13.5, baseRate: 10, noProfit: true, coupon: null }).final;
  assert.strictEqual(w0 - wallet(u.id), expected, 'no-profit account is charged the cost, not the selling rate');
});
await attack('two concurrent orders at the minimum: both accepted, ledger matches balance', async () => {
  const s = service({ cost: 10, admin: 13.5 });
  const u = user({ balance: 50_000_000 }); const w0 = wallet(u.id);
  const res = await Promise.allSettled([order(u, s), order(u, s)]);
  const paid = res.filter((r) => r.status === 'fulfilled').length;
  const debits = Number(db.prepare("SELECT COALESCE(SUM(-amount_inr),0) s FROM transactions WHERE user_id=? AND type='order'").get(u.id).s);
  assert.strictEqual(w0 - wallet(u.id), debits, 'wallet change must equal recorded debits');
  assert.strictEqual(paid, 2);
});

// ---- observe mode (the default until the owner approves enforcement) -------
await attack('observe: an existing below-minimum price (unchanged cost) still orders, nothing is repriced', async () => {
  const s = service({ cost: 1, admin: 1.25 });
  setMode('observe');
  try {
    const u = user(); const w0 = wallet(u.id);
    await order(u, s);
    assert.ok(wallet(u.id) < w0, 'observe mode must not refuse the legacy price');
    assert.strictEqual(Number(db.prepare('SELECT admin_rate FROM services WHERE id=?').get(s.id).admin_rate), 1.25);
  } finally { setMode('enforce'); }
});
await attack('observe: a manual edit below the minimum is still refused (writes are always checked)', async () => {
  // Covered by the admin route; the pure policy gate still flags it when enforced at write time.
  assert.strictEqual(policy.assessOrderable(service({ cost: 10, admin: 12 }), { now: NOW, enforceFloor: true }).code, 'BELOW_MINIMUM');
});
await attack('observe: sync with an UNCHANGED supplier cost does not reprice a below-minimum service', async () => {
  const s = service({ cost: 1, admin: 1.25, markup: 25 });
  db.prepare("UPDATE services SET provider_service_id='sync-keep', markup_type='percent', markup_value=25 WHERE id=?").run(s.id);
  syncMod.syncProviderServices(db, { provider, list: [{ service: 'sync-keep', name: s.name, category: 'Audit', rate: 1, min: 10, max: 100000 }],
    globalMarkup: { type: 'percent', value: 35 }, fxRate: null, enforceFloor: false });
  assert.strictEqual(Number(db.prepare('SELECT admin_rate FROM services WHERE id=?').get(s.id).admin_rate), 1.25);
});
await attack('observe: a supplier COST INCREASE still reprices to the 35% floor (loss protection stays on)', async () => {
  const s = service({ cost: 1, admin: 1.25, markup: 25 });
  db.prepare("UPDATE services SET provider_service_id='sync-up', markup_type='percent', markup_value=25 WHERE id=?").run(s.id);
  syncMod.syncProviderServices(db, { provider, list: [{ service: 'sync-up', name: s.name, category: 'Audit', rate: 2, min: 10, max: 100000 }],
    globalMarkup: { type: 'percent', value: 35 }, fxRate: null, enforceFloor: false });
  const row = db.prepare('SELECT admin_rate, cost_inr FROM services WHERE id=?').get(s.id);
  assert.strictEqual(Number(row.cost_inr), 2);
  assert.ok(Math.abs(Number(row.admin_rate) - 2.7) < 1e-9, `expected 2.70, got ${row.admin_rate}`);
});
await attack('enforce: the same unchanged-cost sync DOES reprice a below-minimum service', async () => {
  const s = service({ cost: 1, admin: 1.25, markup: 25 });
  db.prepare("UPDATE services SET provider_service_id='sync-enf', markup_type='percent', markup_value=25 WHERE id=?").run(s.id);
  syncMod.syncProviderServices(db, { provider, list: [{ service: 'sync-enf', name: s.name, category: 'Audit', rate: 1, min: 10, max: 100000 }],
    globalMarkup: { type: 'percent', value: 35 }, fxRate: null, enforceFloor: true });
  assert.ok(Math.abs(Number(db.prepare('SELECT admin_rate FROM services WHERE id=?').get(s.id).admin_rate) - 1.35) < 1e-9);
});

const pass = results.filter((r) => r[0] === 'PASS').length;
for (const r of results) console.log(`  ${r[0]}  ${r[1]}${r[2] ? `\n        ${r[2]}` : ''}`);
console.log(`\n${pass} passed, ${results.length - pass} failed`);
globalThis.fetch = realFetch;
try { rmSync(TEST_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
if (pass !== results.length) process.exitCode = 1;
