// ---------------------------------------------------------------------------
// Backup-order (admin-imported) customer refill. SQLite, temporary database,
// fixture supplier only: no network, no real supplier order, no money moved.
//   run: node scripts/test-recovered-refill.mjs
// ---------------------------------------------------------------------------
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const TMP = mkdtempSync(path.join(tmpdir(), 'recovered-refill-'));
process.env.DB_FILE = path.join(TMP, 'recovered.db');
process.env.DATABASE_URL = '';
process.env.SMM_TEST = '';
process.env.NODE_ENV = '';

const { getDb } = await import('../server/db.js');
const refills = await import('../server/lib/refills.js');
const { requestRecoveredRefill, recoveredRefillView, recoveredRefillViews, recoveredNumericId, RefillError } = refills;
const db = getDb();

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  PASS  ${name}`); }
  catch (e) { fail++; console.log(`  FAIL  ${name}\n        ${e.message}`); }
}

// ---- fixtures -------------------------------------------------------------
const now = Date.now();
const userA = Number(db.prepare(`INSERT INTO users (email,password_hash,role,name,wallet_balance,total_spent_inr,status,no_profit,created_at)
  VALUES ('rec-a@test.invalid','x','client','A',0,0,'active',0,?)`).run(now).lastInsertRowid);
const userB = Number(db.prepare(`INSERT INTO users (email,password_hash,role,name,wallet_balance,total_spent_inr,status,no_profit,created_at)
  VALUES ('rec-b@test.invalid','x','client','B',0,0,'active',0,?)`).run(now).lastInsertRowid);
const cat = Number(db.prepare("INSERT INTO categories (name,slug) VALUES ('Fixture','fixture-rec')").run().lastInsertRowid);
const prov = Number(db.prepare(`INSERT INTO providers (name,adapter,api_url,api_key,active,created_at,updated_at)
  VALUES ('Fixture supplier','smmpost','https://fixture.invalid','FIXTURE-KEY',1,?,?)`).run(now, now).lastInsertRowid);
const demoProv = Number(db.prepare(`INSERT INTO providers (name,adapter,api_url,api_key,active,created_at,updated_at)
  VALUES ('Demo supplier','demo','https://demo.invalid','DEMO',1,?,?)`).run(now, now).lastInsertRowid);
let sc = 0, fp = 0;
const uniquePs = () => `PS-${++sc}`;
// A service on one supplier with its own supplier service id.
function svc(refill, providerId = prov, providerSvc = uniquePs()) {
  return { id: Number(db.prepare(
    `INSERT INTO services (category_id,provider_id,name,provider_rate,admin_rate,created_at,provider_service_id,refill,cancel,min,max)
     VALUES (?,?,?,?,?,?,?,?,0,1,1000)`).run(cat, providerId, `Svc ${sc}`, 100, 100, now, providerSvc, refill).lastInsertRowid), ps: providerSvc };
}
// A backup order. Its service and supplier ids are fresh unless overridden.
function backup({ user = userA, refill = 1, provider = prov, status = 'COMPLETED', providerOrderId = `SUP-${++fp}`, recPs = null } = {}) {
  const service = svc(refill, provider);
  const ps = recPs ?? service.ps;
  fp++;
  return Number(db.prepare(`INSERT INTO recovered_orders (user_id,service_name,service_id,provider_id,provider_service_id,provider_order_id,
      link,quantity,ordered_at,status,evidence,fingerprint,imported_by,imported_by_email,imported_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(user, 'Svc', service.id, provider, ps, providerOrderId,
    'https://example.invalid/post/1', 100, now - 86400000, status, '{"note":"fixture"}', `fixture-${fp}-${now}`,
    userA, 'admin@test.invalid', now).lastInsertRowid);
}
const row = (id) => db.prepare('SELECT * FROM recovered_orders WHERE id=?').get(id);
// Fixture supplier: scripted status and refill reply, with call counters.
function supplier({ status = 'COMPLETED', reply = { refill: 'RF-1' }, delayMs = 0 } = {}) {
  const s = { status, reply, statusCalls: 0, refillCalls: 0 };
  s.adapter = () => ({
    async orderStatus() { s.statusCalls++; return { status: s.status }; },
    async refill() { s.refillCalls++; if (delayMs) await new Promise((r) => setTimeout(r, delayMs)); return typeof s.reply === 'function' ? s.reply() : s.reply; },
  });
  return s;
}
const asClient = (id) => ({ id, role: 'client' });

// ---- tests ----------------------------------------------------------------
console.log('Backup-order refill tests (temp database)');

await t('ids: only recovered-N with a positive integer is accepted', () => {
  assert.equal(recoveredNumericId('recovered-12'), 12);
  assert.equal(recoveredNumericId('recovered-0'), null);
  assert.equal(recoveredNumericId('recovered-x'), null);
  assert.equal(recoveredNumericId('12'), null);
});

await t('unsupported service: visible as not supported, not eligible, with a reason', () => {
  const id = backup({ refill: 0 });
  const v = recoveredRefillView(db, row(id));
  assert.equal(v.supported, false);
  assert.equal(v.eligible, false);
  assert.match(v.reason, /does not support refill/);
});

await t('completed backup order on a refillable service is eligible with an empty history', () => {
  const id = backup();
  const v = recoveredRefillView(db, row(id));
  assert.equal(v.supported, true);
  assert.equal(v.eligible, true);
  assert.deepEqual(v.history, []);
});

await t('pending backup order is not eligible', () => {
  const id = backup({ status: 'PENDING', providerOrderId: 'SUP-PEND' });
  assert.equal(recoveredRefillView(db, row(id)).eligible, false);
});

await t('demo supplier and mismatched supplier service are never eligible', () => {
  const demo = backup({ provider: demoProv, providerOrderId: 'SUP-DEMO' });
  assert.equal(recoveredRefillView(db, row(demo)).eligible, false);
  const mismatch = backup({ recPs: 'PS-NOT-THE-SAME', providerOrderId: 'SUP-MIS' });
  assert.equal(recoveredRefillView(db, row(mismatch)).eligible, false);
});

await t('another customer cannot refill this backup order', async () => {
  const id = backup();
  const s = supplier();
  await assert.rejects(() => requestRecoveredRefill({ db, user: asClient(userB), recoveredId: id, createAdapterFn: s.adapter }),
    (e) => e instanceof RefillError && e.code === 'NOT_FOUND');
  assert.equal(s.refillCalls, 0, 'no supplier call for a stranger');
});

await t('owner refill: supplier confirms, state REQUESTED with reference, wallet untouched', async () => {
  const id = backup({ providerOrderId: 'SUP-OK' });
  const s = supplier({ reply: { refill: 'RF-777' } });
  const out = await requestRecoveredRefill({ db, user: asClient(userA), recoveredId: id, createAdapterFn: s.adapter });
  assert.equal(out.ok, true);
  assert.equal(out.status, 'REQUESTED');
  assert.equal(row(id).refill_state, 'REQUESTED');
  assert.equal(row(id).refill_reference, 'RF-777');
  assert.equal(s.refillCalls, 1);
  assert.equal(Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(userA).wallet_balance), 0);
  const v = recoveredRefillView(db, row(id));
  assert.equal(v.eligible, false);
  assert.equal(v.history.length, 1);
  assert.equal(v.history[0].status, 'REQUESTED');
});

await t('a second refill for the same backup order is blocked without contacting the supplier', async () => {
  const id = backup({ providerOrderId: 'SUP-TWICE' });
  const s = supplier();
  await requestRecoveredRefill({ db, user: asClient(userA), recoveredId: id, createAdapterFn: s.adapter });
  await assert.rejects(() => requestRecoveredRefill({ db, user: asClient(userA), recoveredId: id, createAdapterFn: s.adapter }));
  assert.equal(s.refillCalls, 1);
});

await t('supplier not yet reporting completed: nothing sent, state returns to NONE, retry allowed later', async () => {
  const id = backup({ providerOrderId: 'SUP-LATE' });
  const s = supplier({ status: 'IN_PROGRESS' });
  await assert.rejects(() => requestRecoveredRefill({ db, user: asClient(userA), recoveredId: id, createAdapterFn: s.adapter }));
  assert.equal(s.refillCalls, 0, 'refill never sent');
  assert.equal(row(id).refill_state, 'NONE');
  s.status = 'COMPLETED';
  const out = await requestRecoveredRefill({ db, user: asClient(userA), recoveredId: id, createAdapterFn: s.adapter });
  assert.equal(out.ok, true);
  assert.equal(s.refillCalls, 1);
});

await t('uncertain supplier reply: state UNKNOWN, blocks further attempts, never resubmits', async () => {
  const id = backup({ providerOrderId: 'SUP-UNK' });
  const s = supplier({ reply: { error: 'timeout at supplier' } });
  await assert.rejects(() => requestRecoveredRefill({ db, user: asClient(userA), recoveredId: id, createAdapterFn: s.adapter }),
    (e) => e.code === 'REFILL_PROVIDER_ERROR');
  assert.equal(row(id).refill_state, 'UNKNOWN');
  assert.equal(recoveredRefillView(db, row(id)).eligible, false);
  await assert.rejects(() => requestRecoveredRefill({ db, user: asClient(userA), recoveredId: id, createAdapterFn: s.adapter }));
  assert.equal(s.refillCalls, 1, 'never resubmitted');
});

await t('simultaneous requests: the supplier is called exactly once', async () => {
  const id = backup({ providerOrderId: 'SUP-RACE' });
  const s = supplier({ delayMs: 15 });
  const results = await Promise.allSettled([
    requestRecoveredRefill({ db, user: asClient(userA), recoveredId: id, createAdapterFn: s.adapter }),
    requestRecoveredRefill({ db, user: asClient(userA), recoveredId: id, createAdapterFn: s.adapter }),
  ]);
  assert.equal(s.refillCalls, 1, 'one supplier refill only');
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
});

await t('customer list views are keyed by the public recovered-N id', () => {
  const id = backup({ providerOrderId: 'SUP-LIST' });
  const views = recoveredRefillViews(db, userA);
  assert.ok(views.has(`recovered-${id}`));
  assert.equal(views.get(`recovered-${id}`).supported, true);
});

await t('the customer order list (userOrders) carries the refill view on backup orders', async () => {
  const { userOrders } = await import('../server/lib/orderRouter.js');
  const id = backup({ providerOrderId: 'SUP-LIST2' });
  const rows = userOrders(db, userA);
  const hit = rows.find((r) => r.id === `recovered-${id}`);
  assert.ok(hit, 'backup order is listed');
  assert.equal(hit.manually_imported, true);
  assert.equal(hit.refill.supported, true);
  assert.equal(hit.refill.eligible, true);
  assert.ok(Array.isArray(hit.refill.history));
});

rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
