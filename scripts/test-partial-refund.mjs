// ---------------------------------------------------------------------------
// Partial / refund CANDIDATE tests (admin confirms before any money moves).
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
const rc = await import(path.join(ROOT, 'server', 'lib/refundCandidates.js'));

const db = getDb();
if (db.isPg) throw new Error('test-partial-refund must run on the temporary SQLite file');

// ---- mock supplier: returns whatever `nextStatus` says ---------------------
let nextStatus = null;
let supplierCalls = 0;
let lastServiceSent = null;
registerProviderAdapter('mockpartial', () => ({
  kind: 'mock',
  async placeOrder(args) { supplierCalls++; lastServiceSent = args.service; return { id: String(900000 + supplierCalls), status: 'PENDING', charge: 1, currency: 'USD' }; },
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
  `INSERT INTO services (category_id, provider_id, provider_service_id, name, provider_rate, admin_rate, cost_inr, cost_checked_at, type, min, max, refill, cancel, status, created_at)
   VALUES (?,?,?,?,10,14,10,?,'Default',10,1000,0,0,1,?)`
).run(CATEGORY_ID, providerId, providerServiceId, name, now, now).lastInsertRowid);
const serviceId = mapService('SUP-100', 'Mapped Service');
const unmappedId = mapService(null, 'Unmapped Service');

db.prepare(
  `INSERT INTO users (email, password_hash, role, name, wallet_balance, total_spent_inr, status, no_profit, created_at)
   VALUES ('partial-user@test.dev','x','client','PR',1000000,0,'active',0,?)`
).run(now);
const user = db.prepare("SELECT * FROM users WHERE email='partial-user@test.dev'").get();
const wallet = () => Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(user.id).wallet_balance);
const refundTotal = (orderId) => Number(db.prepare("SELECT COALESCE(SUM(amount_inr),0) AS s FROM transactions WHERE type='refund' AND ref_id=?").get(orderId).s);
const candidateFor = (orderId) => db.prepare('SELECT * FROM refund_candidates WHERE order_id=?').get(orderId);
const lastOrder = () => db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC LIMIT 1').get(user.id);
const debitOf = (orderId) => -Number(db.prepare("SELECT amount_inr FROM transactions WHERE type='order' AND ref_id=?").get(orderId).amount_inr);

let passed = 0;
const check = (name, fn) => { try { fn(); passed++; console.log(`  PASS  ${name}`); } catch (e) { console.log(`  FAIL  ${name}\n        ${e.message}`); process.exitCode = 1; } };
const expectErr = (fn, status) => { try { fn(); } catch (e) { assert.strictEqual(e.status, status, e.message); return; } throw new Error(`expected status ${status}`); };

// 0) Your example: supplier base ₹30, supplier refunds ₹10, customer paid ₹60 → ₹20.
console.log('\nsuggested amount');
check('base 30, refund 10, paid 60 suggests 20', () => {
  assert.strictEqual(rc.suggestedRefundPaise({ paidPaise: 6000, supplierRefund: 10, supplierBase: 30 }), 2000);
});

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
await orderRouter.placeOrder({ user, serviceId, link: 'https://x.test/p', quantity: 100 });
check('supplier receives its own service id', () => assert.strictEqual(lastServiceSent, 'SUP-100'));
const order1 = lastOrder();
const debit1 = debitOf(order1.id);

// 3) PARTIAL: a candidate is recorded, and NO money moves automatically.
console.log('\npartial → candidate');
const walletBeforePartial = wallet();
nextStatus = { status: 'PARTIAL', remains: 40, startCount: 0, charge: 1, currency: 'USD' };
await orderRouter.syncOrderStatuses();
check('PARTIAL does not credit the wallet', () => assert.strictEqual(wallet(), walletBeforePartial));
check('a pending candidate is created with the suggested share', () => {
  const c = candidateFor(order1.id);
  assert.strictEqual(c.status, 'pending');
  assert.strictEqual(c.suggested_paise, Math.round(debit1 * 0.4));
  assert.strictEqual(c.supplier_refund_source, 'status');
  assert.strictEqual(c.user_paid_paise, debit1);
});
check('order status moved to PARTIAL', () => {
  assert.strictEqual(db.prepare('SELECT status FROM orders WHERE id=?').get(order1.id).status, 'PARTIAL');
});

// 4) Repeated sync keeps one candidate.
await orderRouter.syncOrderStatuses();
check('repeated sync keeps exactly one candidate', () => {
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM refund_candidates WHERE order_id=?').get(order1.id).n, 1);
});

// 5) The supplier's transaction list confirms the refund amount and matches the order.
console.log('\nsupplier transactions');
const csv = [
  'ID,Type,Amount,Date,Details',
  `555001,addition,"₹ 0.40",2026-11-30 06:07:41,"Order ${order1.provider_order_id} Order Refund"`,
  '555002,deduction,"₹ 20.2712",2026-11-30 06:07:41,"Order 1018000 New Order Placed"',
  '555003,addition,"₹ 9.99",2026-11-30 07:00:00,"Order 777777 Order Refund"',
].join('\n');
const imported = rc.importSupplierTransactions(db, providerId, csv);
check('import counts rows and matches the refund to our candidate', () => {
  assert.strictEqual(imported.rows, 3);
  assert.strictEqual(imported.matched, 1);
  assert.deepStrictEqual(imported.unmatched_supplier_orders, ['777777']);
});
check('candidate now carries the transaction amount', () => {
  const c = candidateFor(order1.id);
  assert.strictEqual(c.supplier_refund_source, 'transaction');
  assert.strictEqual(c.supplier_refund, 0.4);
});
check('re-importing the same rows adds nothing', () => {
  const again = rc.importSupplierTransactions(db, providerId, csv);
  assert.strictEqual(again.inserted, 0);
});
check('a malformed paste is refused with a clear message', () => {
  expectErr(() => rc.importSupplierTransactions(db, providerId, 'foo,bar\n1,2'), 400);
});

// 6) Admin approves: credit once, never twice, never above what was paid.
console.log('\nadmin approval');
const walletBeforeApprove = wallet();
const suggested1 = candidateFor(order1.id).suggested_paise;
const out1 = rc.approveRefundCandidate(db, candidateFor(order1.id).id, { adminId: 1 });
check('approve credits the suggested amount once', () => {
  assert.strictEqual(out1.credited_paise, suggested1);
  assert.strictEqual(wallet() - walletBeforeApprove, suggested1);
  assert.strictEqual(refundTotal(order1.id), suggested1);
});
check('approving again is refused and credits nothing', () => {
  expectErr(() => rc.approveRefundCandidate(db, candidateFor(order1.id).id, { adminId: 1 }), 409);
  assert.strictEqual(refundTotal(order1.id), suggested1);
});

// 7) Second order: REFUNDED for all 100 units. Admin can reject, or approve within the cap.
console.log('\nrefunded order and reject');
await orderRouter.placeOrder({ user, serviceId, link: 'https://x.test/q', quantity: 100 });
const order2 = lastOrder();
const debit2 = debitOf(order2.id);
nextStatus = { status: 'REFUNDED', remains: 100, startCount: 0, charge: 1, currency: 'USD' };
await orderRouter.syncOrderStatuses();
const c2 = candidateFor(order2.id);
check('REFUNDED records a candidate for the full debit', () => {
  assert.strictEqual(c2.status, 'pending');
  assert.strictEqual(c2.suggested_paise, debit2);
});
check('an amount above what was paid is refused', () => {
  expectErr(() => rc.approveRefundCandidate(db, c2.id, { adminId: 1, amountPaise: debit2 + 1 }), 400);
});
const walletBeforeReject = wallet();
rc.rejectRefundCandidate(db, c2.id, { adminId: 1 });
check('reject moves no money and sets status', () => {
  assert.strictEqual(wallet(), walletBeforeReject);
  assert.strictEqual(candidateFor(order2.id).status, 'rejected');
});
check('a rejected candidate cannot be approved afterwards', () => {
  expectErr(() => rc.approveRefundCandidate(db, c2.id, { adminId: 1 }), 409);
});

// 8) Listing returns both ids for the admin page.
check('pending list has no entries left after these decisions', () => {
  assert.strictEqual(rc.listRefundCandidates(db, 'pending').length, 0);
  const approved = rc.listRefundCandidates(db, 'approved');
  assert.strictEqual(approved.length, 1);
  assert.strictEqual(approved[0].supplier_service_id, 'SUP-100');
  assert.strictEqual(approved[0].order_ref, order1.order_ref);
});

// 9) Below-cost guard: a service that would sell under the supplier cost never reaches checkout.
console.log('\nbelow-cost guard');
const money = await import(path.join(ROOT, 'server', 'lib', 'money.js'));
const sync = await import(path.join(ROOT, 'server', 'lib', 'providerSync.js'));
check('sellsBelowCost: sell 5 under cost 10 is below cost', () => assert.strictEqual(money.sellsBelowCost(5, 10), true));
check('sellsBelowCost: exact cost and no-profit accounts are allowed', () => {
  assert.strictEqual(money.sellsBelowCost(10, 10), false);
  assert.strictEqual(money.sellsBelowCost(5, 10, true), false);
});
check('stored sell below new supplier cost is repriced, not kept as an override', () => {
  const d = sync.resolveSyncedAdminRate({ provider_rate: 8, admin_rate: 9.7, markup_type: 'percent', markup_value: 35 }, 12, null);
  assert.notStrictEqual(d.action, 'override');
  assert.ok(Math.abs(d.adminRate - 16.2) < 1e-9, `got ${d.adminRate}`);
});
check('a manual sell above the new cost is still kept as an override', () => {
  const d = sync.resolveSyncedAdminRate({ provider_rate: 8, admin_rate: 20, markup_type: 'percent', markup_value: 35 }, 12, null);
  assert.strictEqual(d.action, 'override');
  assert.strictEqual(d.adminRate, 20);
});
const belowCostId = Number(db.prepare(
  `INSERT INTO services (category_id, provider_id, provider_service_id, name, provider_rate, admin_rate, cost_inr, cost_checked_at, type, min, max, refill, cancel, status, created_at)
   VALUES (?,?,?,?,10,5,10,?,'Default',10,1000,0,0,1,?)`
).run(CATEGORY_ID, providerId, 'SUP-BELOW', 'Below Cost Service', now, now).lastInsertRowid);
const calls0 = supplierCalls;
const bal0 = wallet();
await assert.rejects(
  orderRouter.placeOrder({ user, serviceId: belowCostId, link: 'https://x.test/z', quantity: 100 }),
  (e) => e.code === 'SERVICE_UNAVAILABLE'
).then(() => check('below-cost order is refused with no debit and no supplier call', () => {
  assert.strictEqual(wallet(), bal0);
  assert.strictEqual(supplierCalls, calls0);
}));

console.log(`\npartial refund candidate tests: ${passed} passed, ${process.exitCode ? 'FAILURES' : '0 failed'}`);
globalThis.fetch = realFetch;
