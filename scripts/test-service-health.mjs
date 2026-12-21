// ---------------------------------------------------------------------------
// Automatic service health and supplier-cancel refunds.
// Temporary SQLite file only: no network, no supplier, no real money.
//   run: node scripts/test-service-health.mjs
// ---------------------------------------------------------------------------
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB_FILE = path.join(os.tmpdir(), `service-health-test-${process.pid}.db`);
process.env.DB_FILE = DB_FILE;
process.env.DATABASE_URL = '';
process.env.SMM_TEST = '';
process.env.NODE_ENV = '';

globalThis.fetch = async () => { throw new Error('network disabled in tests'); };

const dbm = await import(path.join(ROOT, 'server', 'db.js'));
const H = await import(path.join(ROOT, 'server', 'lib', 'serviceHealth.js'));
const { applySupplierCanceled } = await import(path.join(ROOT, 'server', 'lib', 'autoRefund.js'));
const { classifyService, createVisibilityContext, VISIBILITY } = await import(path.join(ROOT, 'server', 'lib', 'clientCatalog.js'));
const { quoteOrder } = await import(path.join(ROOT, 'server', 'lib', 'orderRouter.js'));

const db = dbm.getDb();
if (db.isPg) throw new Error('test-service-health must run on the temporary SQLite file');

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); pass++; console.log(`  PASS  ${name}`); }
  catch (e) { fail++; console.log(`  FAIL  ${name}\n        ${String(e.message).split('\n').slice(0, 4).join(' / ')}`); }
};

console.log('\ndecision rules');
t('two failures keep the service live', () => {
  assert.equal(H.healthDecision({ failures: 2, finals: 2 }).state, H.HEALTH_LIVE);
});
t('three failures pause the service', () => {
  assert.equal(H.healthDecision({ failures: 3, finals: 3 }).state, H.HEALTH_PAUSED);
});
t('five failures quarantine the service', () => {
  assert.equal(H.healthDecision({ failures: 5, finals: 5 }).state, H.HEALTH_QUARANTINED);
});
t('half of six final orders failing quarantines it', () => {
  assert.equal(H.healthDecision({ failures: 3, finals: 6 }).state, H.HEALTH_QUARANTINED);
});
t('three of ten failures only pauses it', () => {
  assert.equal(H.healthDecision({ failures: 3, finals: 10 }).state, H.HEALTH_PAUSED);
});
t('no orders at all means live', () => {
  assert.equal(H.healthDecision({ failures: 0, finals: 0 }).state, H.HEALTH_LIVE);
});

// ---- fixtures -------------------------------------------------------------
const now = Date.now();
const DAY = 86_400_000;
db.prepare('INSERT INTO users (email, password_hash, role, name, wallet_balance, total_spent_inr, created_at) VALUES (?,?,?,?,?,?,?)')
  .run('health-client@test.dev', 'x', 'client', 'Health Client', 0, 0, now);
const userId = Number(db.prepare("SELECT id FROM users WHERE email='health-client@test.dev'").get().id);
db.prepare("INSERT INTO providers (name, api_url, api_key, adapter, currency, active, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
  .run('Health Supplier', 'https://s.example', 'x', 'demo', 'INR', 1, now, now);
const providerId = Number(db.prepare("SELECT id FROM providers WHERE name='Health Supplier'").get().id);
db.prepare("INSERT INTO categories (name, slug, icon, sort, active) VALUES (?,?,?,?,?)")
  .run('Health Cat', 'health-cat', 'package', 0, 1);
const categoryId = Number(db.prepare("SELECT id FROM categories WHERE slug='health-cat'").get().id);

let seq = 0;
const newService = (over = {}) => {
  const name = `Health Service ${++seq}`;
  db.prepare(
    `INSERT INTO services (category_id, provider_id, provider_service_id, name, min, max, provider_rate,
       cost_inr, cost_checked_at, admin_rate, markup_type, markup_value, status, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(categoryId, providerId, `svc-${seq}`, name, 1, 100000, 10, 10, now, 20, 'percent', 100, 1, now);
  return Number(db.prepare('SELECT id FROM services WHERE name=?').get(name).id);
};

const newOrder = (serviceId, { status = 'PENDING', paid = 10_000, updatedAt = now, remains = 0 } = {}) => {
  const ref = `ORD-H${++seq}`;
  db.prepare(
    `INSERT INTO orders (order_ref, user_id, service_id, provider_id, link, quantity, price_inr, base_cost_inr,
       status, start_count, remains, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(ref, userId, serviceId, providerId, 'https://insta.test/p/1', 1000, paid, 500, status, 0, remains, updatedAt, updatedAt);
  const id = Number(db.prepare('SELECT id FROM orders WHERE order_ref=?').get(ref).id);
  db.prepare(
    `INSERT INTO transactions (user_id, type, amount_inr, balance_after, ref_id, meta_json, created_at)
     VALUES (?, 'order', ?, 0, ?, '{}', ?)`
  ).run(userId, -paid, id, updatedAt);
  return id;
};

console.log('\nhealth evaluation');
const svc = newService();
t('a service with three cancelled orders is paused once', () => {
  newOrder(svc, { status: 'CANCELED' });
  newOrder(svc, { status: 'FAILED' });
  newOrder(svc, { status: 'REFUNDED' });
  const out = H.evaluateServiceHealth(db, svc, { now });
  assert.equal(out.changed, true);
  assert.equal(out.state, H.HEALTH_PAUSED);
  const row = db.prepare('SELECT health_state, health_reason FROM services WHERE id=?').get(svc);
  assert.equal(row.health_state, 'paused');
  assert.ok(row.health_reason.length > 0);
});
t('a second evaluation changes nothing', () => {
  const out = H.evaluateServiceHealth(db, svc, { now });
  assert.equal(out.changed, false);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM service_health_events WHERE service_id=?').get(svc).c, 1);
});
t('more failures escalate it to quarantined', () => {
  newOrder(svc, { status: 'CANCELED' });
  newOrder(svc, { status: 'CANCELED' });
  const out = H.evaluateServiceHealth(db, svc, { now });
  assert.equal(out.state, H.HEALTH_QUARANTINED);
});
t('a completed order does not change the state', () => {
  const other = newService();
  newOrder(other, { status: 'COMPLETED' });
  const out = H.evaluateServiceHealth(db, other, { now });
  assert.equal(out.changed, false);
  assert.equal(out.state, H.HEALTH_LIVE);
});
t('the review list shows only paused and quarantined services', () => {
  const list = H.listServicesForReview(db, { now });
  const ids = list.map((s) => s.id);
  assert.ok(ids.includes(svc));
  assert.equal(list.find((s) => s.id === svc).health_state, 'quarantined');
});
t('the detail view lists the failed orders and the events', () => {
  const d = H.serviceHealthDetail(db, svc, { now });
  assert.equal(d.failure_count, 5);
  assert.equal(d.finals, 5);
  assert.equal(d.events.length, 2);
  assert.equal(d.failed_orders.length, 5);
});
t('restore puts it back live and old failures stop counting', () => {
  const out = H.restoreServiceHealth(db, { serviceId: svc, adminEmail: 'admin@test.dev', now: now + 1000 });
  assert.equal(out.ok, true);
  const fresh = H.evaluateServiceHealth(db, svc, { now: now + 1000 });
  assert.equal(fresh.changed, false);
  assert.equal(fresh.state, H.HEALTH_LIVE);
  assert.equal(fresh.failures, 0);
});
t('after a restore, new failures pause it again', () => {
  const later = now + 2000;
  newOrder(svc, { status: 'CANCELED', updatedAt: later });
  newOrder(svc, { status: 'CANCELED', updatedAt: later });
  newOrder(svc, { status: 'CANCELED', updatedAt: later });
  const out = H.evaluateServiceHealth(db, svc, { now: later });
  assert.equal(out.state, H.HEALTH_PAUSED);
});

console.log('\ncatalog and ordering');
t('a paused service is hidden from the catalog', () => {
  const rows = db.prepare('SELECT * FROM services WHERE id=?').all(svc);
  const ctx = createVisibilityContext({
    categories: db.prepare('SELECT id, name FROM categories WHERE active=1').all(),
    allCategories: db.prepare('SELECT id, name FROM categories').all(),
    providers: db.prepare('SELECT id, active FROM providers').all(),
  });
  const c = classifyService(rows[0], ctx);
  assert.equal(c.bucket, VISIBILITY.HIDDEN_SUPPLIER_UNAVAILABLE);
  assert.equal(c.categoryId, null);
});
t('a live service is still shown', () => {
  const live = newService();
  const rows = db.prepare('SELECT * FROM services WHERE id=?').all(live);
  const ctx = createVisibilityContext({
    categories: db.prepare('SELECT id, name FROM categories WHERE active=1').all(),
    allCategories: db.prepare('SELECT id, name FROM categories').all(),
    providers: db.prepare('SELECT id, active FROM providers').all(),
  });
  assert.equal(classifyService(rows[0], ctx).bucket, VISIBILITY.VISIBLE);
});
t('quoting a paused service is refused', () => {
  assert.throws(() => quoteOrder({ serviceId: svc, quantity: 1000, noProfit: false }), (e) => e.code === 'BAD_SERVICE');
});

console.log('\nautomatic refund on supplier cancel');
let refundOrder;
t('a supplier cancel refunds what the customer paid, once', () => {
  const service = newService();
  refundOrder = newOrder(service, { status: 'IN_PROGRESS', paid: 12_345 });
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(refundOrder);
  const before = Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(userId).wallet_balance);
  const out = applySupplierCanceled({
    db, order,
    set: { status: 'CANCELED', startCount: 0, remains: 1000, charge: null, currency: 'INR', fxStore: null, updatedAt: now + 10 },
  });
  assert.equal(out.applied, true);
  assert.equal(out.refund_paise, 12_345);
  const after = Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(userId).wallet_balance);
  assert.equal(after, before + 12_345);
  const tx = db.prepare("SELECT * FROM transactions WHERE type='refund' AND ref_id=?").all(refundOrder);
  assert.equal(tx.length, 1);
  assert.equal(Number(tx[0].amount_inr), 12_345);
});
t('the same cancel cannot refund a second time', () => {
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(refundOrder);
  const out = applySupplierCanceled({
    db, order,
    set: { status: 'CANCELED', startCount: 0, remains: 1000, charge: null, currency: 'INR', fxStore: null, updatedAt: now + 20 },
  });
  assert.equal(out.applied, false);
  assert.equal(out.refund_paise, 0);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM transactions WHERE type='refund' AND ref_id=?").get(refundOrder).c, 1);
});
t('an earlier partial refund is not paid twice', () => {
  const service = newService();
  const id = newOrder(service, { status: 'IN_PROGRESS', paid: 5_000 });
  db.prepare("INSERT INTO transactions (user_id, type, amount_inr, balance_after, ref_id, meta_json, created_at) VALUES (?, 'refund', ?, 0, ?, '{}', ?)")
    .run(userId, 2_000, id, now);
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
  const out = applySupplierCanceled({
    db, order,
    set: { status: 'CANCELED', startCount: 0, remains: 1000, charge: null, currency: 'INR', fxStore: null, updatedAt: now + 30 },
  });
  assert.equal(out.refund_paise, 3_000);
});
t('an order with no payment is not refunded', () => {
  const service = newService();
  const ref = `ORD-HN${++seq}`;
  db.prepare(
    `INSERT INTO orders (order_ref, user_id, service_id, provider_id, link, quantity, price_inr, base_cost_inr,
       status, start_count, remains, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(ref, userId, service, providerId, 'https://insta.test/p/2', 100, 0, 0, 'IN_PROGRESS', 0, 100, now, now);
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(Number(db.prepare('SELECT id FROM orders WHERE order_ref=?').get(ref).id));
  const out = applySupplierCanceled({
    db, order,
    set: { status: 'CANCELED', startCount: 0, remains: 100, charge: null, currency: 'INR', fxStore: null, updatedAt: now + 40 },
  });
  assert.equal(out.applied, true);
  assert.equal(out.refund_paise, 0);
});

console.log(`\nservice health tests: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
