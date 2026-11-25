// Integration: Discord hooks inside the real order code paths (reconcile accept/reject,
// admin cancel). Uses the real db.js against a temp SQLite file. Run with the TEST-ONLY
// dotenv stub: node --import ./scripts/support/register-dotenv-stub.mjs scripts/test-discord-order-hooks.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = mkdtempSync(path.join(tmpdir(), 'discord-hooks-'));
process.env.DB_FILE = path.join(TEST_DIR, 'hooks.db');
process.env.ADMIN_EMAIL_1 = 'admin@example.test';
process.env.ADMIN_PASSWORD_1 = 'not-a-real-password-test-only';
process.env.BACKUP_ENCRYPTION_KEY = 'test-only-key-0123456789-abcdefghijklmnop';
const ENV = process.env;

const { getDb } = await import(path.join(ROOT, 'server', 'db.js'));
const D = await import(path.join(ROOT, 'server', 'lib', 'discordLogs.js'));
const { reconcileOrder } = await import(path.join(ROOT, 'server', 'lib', 'orderLifecycle.js'));
const { cancelOrder } = await import(path.join(ROOT, 'server', 'lib', 'orderRouter.js'));
const { registerProviderAdapter } = await import(path.join(ROOT, 'server', 'lib', 'provider.js'));
// Local fake supplier: cancel succeeds; no network.
registerProviderAdapter('hooksfake', () => ({ kind: 'mock', async placeOrder() { return { id: 'X' }; }, async cancel() { return {}; } }));

let passed = 0, failed = 0;
const t = async (name, fn) => { try { await fn(); passed++; console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); } };

const db = getDb();
db.prepare("INSERT INTO users (email,password_hash,role,name,created_at) VALUES ('buyer@example.test','x','client','Buyer One',0)").run();
const buyer = db.prepare("SELECT id FROM users WHERE email='buyer@example.test'").get().id;
const admin = { id: 1, role: 'admin', email: 'admin@example.test' };
db.prepare("INSERT INTO categories (name,slug) VALUES ('Cat','cat-hooks')").run();
const cat = db.prepare("SELECT id FROM categories WHERE slug='cat-hooks'").get().id;
db.prepare("INSERT INTO providers (name,adapter,currency,created_at,updated_at) VALUES ('Smm A','smmpost','USD',0,0)").run();
db.prepare("INSERT INTO providers (name,adapter,currency,created_at,updated_at) VALUES ('Demo B','hooksfake','USD',0,0)").run();
const prov = db.prepare("SELECT id, adapter FROM providers WHERE name='Smm A'").get().id;
const demo = db.prepare("SELECT id FROM providers WHERE name='Demo B'").get().id;
db.prepare(`INSERT INTO services (category_id,provider_id,name,provider_rate,admin_rate,cancel,created_at) VALUES (?,?,'Svc',10,20,1,0)`).run(cat, prov);
const svc = db.prepare("SELECT id FROM services WHERE name='Svc'").get().id;

let seq = 0;
function mkOrder({ status, provider, price = 20000 }) {
  const ref = `HK${++seq}`;
  const r = db.prepare(`INSERT INTO orders (order_ref,user_id,service_id,provider_id,link,quantity,price_inr,base_cost_inr,discount_inr,status,created_at,updated_at)
    VALUES (?,?,?,?,'https://example.test/x',100,?,0,0,?,1000,1000)`).run(ref, buyer, svc, provider, price, status);
  const id = Number(r.lastInsertRowid);
  // Undelivered quantity equals the full order, so a cancel refunds the whole price.
  db.prepare("UPDATE orders SET remains=100 WHERE id=?").run(id);
  db.prepare("INSERT INTO transactions (user_id,type,amount_inr,balance_after,ref_id,created_at) VALUES (?,'order',?,0,?,1000)").run(buyer, -price, id);
  return id;
}
const outboxCount = (kind) => db.prepare('SELECT COUNT(*) c FROM discord_outbox WHERE kind=?').get(kind).c;
const outboxRows = () => db.prepare('SELECT * FROM discord_outbox').all();

await t('channels off by default: reconcile accept still succeeds and queues nothing', () => {
  const id = mkOrder({ status: 'AMBIGUOUS', provider: prov });
  const out = reconcileOrder({ db, admin, orderId: id, action: 'accept', providerOrderId: 'SUP-100' });
  assert.equal(out.status, 'PENDING');
  assert.equal(outboxCount('order'), 0);
});

D.saveBotToken(db, 'FAKE.HOOKS.TOKEN-abcdefghijklmnopqrstuvwxyz0123', ENV);
D.saveChannel(db, 'order', { channel_id: '123456789012345678', enabled: true }, ENV);
D.saveChannel(db, 'profit', { channel_id: '323456789012345678', enabled: true }, ENV);

await t('reconcile accept with order channel on: exactly one order-created event', () => {
  const id = mkOrder({ status: 'AMBIGUOUS', provider: prov });
  reconcileOrder({ db, admin, orderId: id, action: 'accept', providerOrderId: 'SUP-200' });
  assert.equal(outboxCount('order'), 1);
  const payload = outboxRows().find((r) => r.kind === 'order').payload_json;
  assert.ok(payload.includes('New order placed'));
  assert.ok(!payload.includes('buyer@example.test'));
  assert.ok(!payload.includes('FAKE.HOOKS.TOKEN'));
});

await t('repeated reconcile of the same order does not add a second event', () => {
  const id = mkOrder({ status: 'AMBIGUOUS', provider: prov });
  reconcileOrder({ db, admin, orderId: id, action: 'accept', providerOrderId: 'SUP-300' });
  assert.throws(() => reconcileOrder({ db, admin, orderId: id, action: 'accept', providerOrderId: 'SUP-300' }));
  assert.equal(outboxCount('order'), 2, 'one per distinct order, none for the rejected repeat');
});

await t('reconcile reject (refund path) creates no order-created event', () => {
  const before = outboxCount('order');
  const id = mkOrder({ status: 'AMBIGUOUS', provider: prov });
  reconcileOrder({ db, admin, orderId: id, action: 'reject' });
  assert.equal(outboxCount('order'), before);
});

await t('admin cancel of a PENDING order queues one closure; a second cancel does not', async () => {
  const id = mkOrder({ status: 'PENDING', provider: demo, price: 20000 });
  const out = await cancelOrder({ admin, orderId: id });
  assert.equal(out.status, 'CANCELED');
  assert.equal(outboxCount('profit'), 1);
  const row = db.prepare("SELECT payload_json FROM discord_outbox WHERE kind='profit'").get();
  assert.ok(row.payload_json.includes('Order closed'));
  await assert.rejects(cancelOrder({ admin, orderId: id }));
  assert.equal(outboxCount('profit'), 1);
});

await t('cancelled order records realized revenue from the refund ledger, not as completed', () => {
  const snap = db.prepare("SELECT status, realized_inr, revenue_inr, refunds_inr FROM order_financial_snapshots WHERE status='CANCELED' ORDER BY id DESC LIMIT 1").get();
  assert.ok(snap);
  assert.equal(snap.realized_inr, 0);
  assert.equal(snap.revenue_inr, 20000);
  assert.equal(snap.refunds_inr, 20000);
});

await t('disabled profit channel does not block cancel (business action succeeds)', async () => {
  D.saveChannel(db, 'profit', { channel_id: '323456789012345678', enabled: false }, ENV);
  const id = mkOrder({ status: 'PENDING', provider: demo });
  const out = await cancelOrder({ admin, orderId: id });
  assert.equal(out.status, 'CANCELED');
});


// ---- Phase 2: partial refunds, repeated cancels, historical FX through real code paths
const { settleAccepted } = await import(path.join(ROOT, 'server', 'lib', 'orderLifecycle.js'));
const { syncOrderStatuses } = await import(path.join(ROOT, 'server', 'lib', 'orderRouter.js'));
let syncState = { status: 'COMPLETED', charge: 0.5, currency: 'USD', startCount: 0, remains: 0 };
registerProviderAdapter('hooksync', () => ({ kind: 'mock', async placeOrder() { return { id: 'X' }; }, async cancel() { return {}; }, async orderStatus() { return { ...syncState }; } }));
db.prepare("INSERT INTO providers (name,adapter,currency,created_at,updated_at) VALUES ('Sync C','hooksync','USD',0,0)").run();
const syncProv = db.prepare("SELECT id FROM providers WHERE name='Sync C'").get().id;
const refundRows = (id) => db.prepare("SELECT amount_inr FROM transactions WHERE type='refund' AND ref_id=?").all(id);

await t('partial cancel refunds only the undelivered share (40 of 100 remaining)', async () => {
  const id = mkOrder({ status: 'PENDING', provider: demo, price: 20000 });
  db.prepare("UPDATE orders SET remains=40 WHERE id=?").run(id);
  const out = await cancelOrder({ admin, orderId: id });
  assert.equal(out.refund_inr, 8000);
  assert.deepEqual(refundRows(id).map((r) => r.amount_inr), [8000]);
  const snap = db.prepare("SELECT realized_inr, refunds_inr, revenue_inr FROM order_financial_snapshots WHERE order_id=? AND status='CANCELED'").get(id);
  assert.equal(snap.revenue_inr, 20000); assert.equal(snap.refunds_inr, 8000); assert.equal(snap.realized_inr, 12000);
});
await t('repeated cancel creates no second refund (exactly one refund row)', async () => {
  const id = mkOrder({ status: 'PENDING', provider: demo, price: 20000 });
  db.prepare("UPDATE orders SET remains=100 WHERE id=?").run(id);
  await cancelOrder({ admin, orderId: id });
  await assert.rejects(cancelOrder({ admin, orderId: id }));
  assert.equal(refundRows(id).length, 1);
  assert.equal(refundRows(id)[0].amount_inr, 20000);
});
await t('supplier acceptance stores the exchange rate in force at that moment', () => {
  db.prepare("UPDATE settings SET value='100' WHERE key='exchange_rate'").run();
  const id = mkOrder({ status: 'AMBIGUOUS', provider: syncProv, price: 10000, charge: null, currency: null });
  db.prepare("UPDATE orders SET status='SUBMITTING' WHERE id=?").run(id);
  const r = settleAccepted({ db, orderId: id, providerOrderId: 'SUP-A1', initialStatus: 'PENDING', charge: 0.25, currency: 'USD' });
  assert.equal(r.ok, true);
  assert.equal(db.prepare("SELECT provider_fx_rate FROM orders WHERE id=?").get(id).provider_fx_rate, 100);
});
await t('status sync stores the rate at first charge; repeated sync callbacks keep it; later rate change does not rewrite history', async () => {
  db.prepare("UPDATE settings SET value='100' WHERE key='exchange_rate'").run();
  const id = mkOrder({ status: 'PENDING', provider: syncProv, price: 10000, charge: null, currency: null });
  db.prepare("UPDATE orders SET provider_order_id='SUP-S1' WHERE id=?").run(id);
  syncState = { status: 'COMPLETED', charge: 0.5, currency: 'USD', startCount: 0, remains: 0 };
  await syncOrderStatuses();
  assert.equal(db.prepare("SELECT status, provider_fx_rate FROM orders WHERE id=?").get(id).status, 'COMPLETED');
  assert.equal(db.prepare("SELECT provider_fx_rate r FROM orders WHERE id=?").get(id).r, 100);
  db.prepare("UPDATE settings SET value='130' WHERE key='exchange_rate'").run();
  await syncOrderStatuses();
  assert.equal(db.prepare("SELECT provider_fx_rate r FROM orders WHERE id=?").get(id).r, 100, 'repeat callback must not restamp');
  const snaps = db.prepare("SELECT COUNT(*) c, MAX(cost_inr) cost, MAX(fx_source) src FROM order_financial_snapshots WHERE order_id=?").get(id);
  assert.equal(snaps.c, 1); assert.equal(snaps.cost, 5000); assert.equal(snaps.src, 'stored_at_charge');
  db.prepare("UPDATE settings SET value='100' WHERE key='exchange_rate'").run();
});
console.log(`\n${passed} passed, ${failed} failed`);
rmSync(TEST_DIR, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
