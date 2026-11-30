// ---------------------------------------------------------------------------
// Partial refund + supplier-id regression tests.
// MOCKED supplier only: no network, no real orders, throwaway SQLite file.
//   run: node scripts/test-partial-refund.mjs
// ---------------------------------------------------------------------------
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = mkdtempSync(path.join(tmpdir(), 'partial-refund-'));
process.env.DB_FILE = path.join(TEST_DIR, 'partial.db');
process.env.DATABASE_URL = '';
process.env.SMM_TEST = '';
process.env.NODE_ENV = '';
process.env.ADMIN_EMAIL_1 = 'partial-admin@test.dev';
process.env.ADMIN_PASSWORD_1 = 'partial-admin-pass-1';
process.env.SESSION_SECRET = 'partial-session-secret';

const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('network disabled in tests'); };

const { getDb } = await import(path.join(ROOT, 'server', 'db.js'));
const { registerProviderAdapter } = await import(path.join(ROOT, 'server', 'lib/provider.js'));
const orderRouter = await import(path.join(ROOT, 'server', 'lib/orderRouter.js'));

const db = getDb();
if (db.isPg) throw new Error('test-partial-refund must run on the temporary SQLite file');

// ---- mock supplier: returns whatever `nextStatus` says ---------------------
let nextStatus = null;
let supplierCalls = 0;
let lastServiceSent = null;
registerProviderAdapter('mockpartial', () => ({
  kind: 'mock',
  async placeOrder(args) { supplierCalls++; lastServiceSent = args.service; return { id: `P-${supplierCalls}`, status: 'PENDING', charge: 1, currency: 'USD' }; },
  async orderStatus() { return nextStatus; },
  async cancel() { return {}; },
}));

// ---- fixtures ---------------------------------------------------------------
const now = Date.now();
db.prepare("INSERT INTO categories (name, slug) VALUES ('Partial', 'partial-test')").run();
const CATEGORY_ID = db.prepare("SELECT id FROM categories WHERE slug='partial-test'").get().id;
const providerId = Number(db.prepare(
  `INSERT INTO providers (name, adapter, api_url, api_key, active, balance, currency, markup_type, markup_value, created_at, updated_at)
   VALUES ('Partial Supplier','mockpartial','https://supplier.invalid/api','k',1,100000,'USD','percent',25,?,?)`
).run(now, now).lastInsertRowid);
const mapService = (providerServiceId, name) => Number(db.prepare(
  `INSERT INTO services (category_id, provider_id, provider_service_id, name, provider_rate, admin_rate, type, min, max, refill, cancel, status, created_at)
   VALUES (?,?,?,?,10,12.5,'Default',10,1000,0,0,1,?)`
).run(CATEGORY_ID, providerId, providerServiceId, name, now).lastInsertRowid);
const serviceId = mapService('SUP-100', 'Mapped Service');
const unmappedId = mapService(null, 'Unmapped Service');

db.prepare(
  `INSERT INTO users (email, password_hash, role, name, wallet_balance, total_spent_inr, status, no_profit, created_at)
   VALUES ('partial-user@test.dev','x','client','PR',1000000,0,'active',0,?)`
).run(now);
const user = db.prepare("SELECT * FROM users WHERE email='partial-user@test.dev'").get();
const wallet = () => Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(user.id).wallet_balance);
const refunds = () => db.prepare("SELECT amount_inr, meta_json FROM transactions WHERE user_id=? AND type='refund' ORDER BY id").all(user.id);

let passed = 0;
const check = (name, fn) => { try { fn(); passed++; console.log(`  PASS  ${name}`); } catch (e) { console.log(`  FAIL  ${name}\n        ${e.message}`); process.exitCode = 1; } };

// 1) Unmapped service is refused before any debit or supplier call.
console.log('\nsupplier service id');
const before = { balance: wallet(), calls: supplierCalls };
await assert.rejects(
  orderRouter.placeOrder({ user, serviceId: unmappedId, link: 'https://x.test/p', quantity: 100 }),
  (e) => e.code === 'UNMAPPED_SERVICE'
).then(() => check('unmapped service is refused with no debit and no supplier call', () => {
  assert.strictEqual(wallet(), before.balance);
  assert.strictEqual(supplierCalls, before.calls);
}));

// 2) Mapped service sends the SUPPLIER id, never our internal id.
const placed = await orderRouter.placeOrder({ user, serviceId, link: 'https://x.test/p', quantity: 100 });
check('supplier receives its own service id', () => assert.strictEqual(lastServiceSent, 'SUP-100'));
void placed;
const order = db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC LIMIT 1').get(user.id);
const debit = -Number(db.prepare("SELECT amount_inr FROM transactions WHERE type='order' AND ref_id=?").get(order.id).amount_inr);

// 3) Supplier reports PARTIAL with 40 of 100 undelivered: refund 40% of the debit, once.
console.log('\npartial refund');
const afterOrder = wallet();
nextStatus = { status: 'PARTIAL', remains: 40, startCount: 0, charge: 1, currency: 'USD' };
await orderRouter.syncOrderStatuses();
const expected = Math.round((debit * 40) / 100);
check(`PARTIAL refunds the undelivered share (${expected} paise)`, () => {
  assert.strictEqual(wallet() - afterOrder, expected);
  assert.strictEqual(refunds().length, 1);
  assert.strictEqual(db.prepare('SELECT status, remains FROM orders WHERE id=?').get(order.id).status, 'PARTIAL');
});
check('refund row carries the public order id and reason', () => {
  const meta = JSON.parse(refunds()[0].meta_json);
  assert.strictEqual(meta.order, order.order_ref);
  assert.strictEqual(meta.reason, 'supplier_partial');
});

// 4) A repeated sync with the same status does not refund again.
await orderRouter.syncOrderStatuses();
check('repeated sync does not refund twice', () => {
  assert.strictEqual(refunds().length, 1);
});

// 5) A second order refunded by the supplier (REFUNDED, all 100 undelivered) gets
// its full debit back exactly once, and a repeated sync adds nothing.
const placed2 = await orderRouter.placeOrder({ user, serviceId, link: 'https://x.test/q', quantity: 100 });
void placed2;
const order2 = db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC LIMIT 1').get(user.id);
const debit2 = -Number(db.prepare("SELECT amount_inr FROM transactions WHERE type='order' AND ref_id=?").get(order2.id).amount_inr);
const beforeRefunded = refunds().reduce((s, r) => s + Number(r.amount_inr), 0);
nextStatus = { status: 'REFUNDED', remains: 100, startCount: 0, charge: 1, currency: 'USD' };
await orderRouter.syncOrderStatuses();
await orderRouter.syncOrderStatuses();
check('REFUNDED refunds the full debit once', () => {
  const added = refunds().reduce((s, r) => s + Number(r.amount_inr), 0) - beforeRefunded;
  assert.strictEqual(added, debit2, `added ${added}, expected ${debit2}`);
  assert.strictEqual(db.prepare('SELECT status FROM orders WHERE id=?').get(order2.id).status, 'REFUNDED');
});

console.log(`\npartial refund tests: ${passed} passed, ${process.exitCode ? 'FAILURES' : '0 failed'}`);
globalThis.fetch = realFetch;
