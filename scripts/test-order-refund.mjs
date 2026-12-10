// Manual order refunds: full (everything paid for the order) and partial (an amount
// up to what is still refundable), plus the guards that stop a refund from going past
// the price or double-refunding through another path.
// Temporary database only. No network, no supplier, no real money.
// Run: node --import ./scripts/support/register-dotenv-stub.mjs scripts/test-order-refund.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = mkdtempSync(path.join(tmpdir(), 'order-refund-'));
process.env.DB_FILE = path.join(TEST_DIR, 'refund.db');
process.env.ADMIN_EMAIL_1 = 'admin@example.test';
process.env.ADMIN_PASSWORD_1 = 'not-a-real-password-test-only';

const { getDb } = await import(path.join(ROOT, 'server', 'db.js'));
const { config } = await import(path.join(ROOT, 'server', 'config.js'));
const R = await import(path.join(ROOT, 'server', 'lib', 'orderRefund.js'));
const C = await import(path.join(ROOT, 'server', 'lib', 'refundCandidates.js'));

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); }
};
const expectCode = (fn, code) => {
  try { fn(); } catch (e) { assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`); return; }
  assert.fail(`expected ${code} but it succeeded`);
};

const db = getDb();
const adminEmail = Object.keys(config.admins)[0] || 'admin@example.test';
const admin = { id: 1, email: adminEmail, role: 'admin' };
const client = { id: 2, email: 'client@example.test', role: 'client' };

db.prepare("INSERT INTO users (email,password_hash,role,name,created_at,wallet_balance,total_spent_inr) VALUES ('payer.refund@example.test','x','client','Payer',0,0,0)").run();
const userId = Number(db.prepare("SELECT id FROM users WHERE email='payer.refund@example.test'").get().id);
const wallet = () => Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(userId).wallet_balance);
const spent = () => Number(db.prepare('SELECT total_spent_inr FROM users WHERE id=?').get(userId).total_spent_inr);

let seq = 0;
// Creates an order and its checkout debit, the same way reserveOrder does.
function makeOrder({ status = 'COMPLETED', paid = 10000, quantity = 100, remains = 0 } = {}) {
  seq++;
  const ref = `ORD-TEST-${seq}`;
  const now = Date.now();
  db.prepare(`INSERT INTO orders (order_ref, user_id, service_id, provider_id, link, quantity, price_inr, base_cost_inr,
              status, start_count, remains, created_at, updated_at) VALUES (?,?,NULL,NULL,'https://example.test/p',?,?,?,?,0,?,?,?)`)
    .run(ref, userId, quantity, paid, Math.round(paid / 2), status, remains, now, now);
  const id = Number(db.prepare('SELECT id FROM orders WHERE order_ref=?').get(ref).id);
  db.prepare(`INSERT INTO transactions (user_id, type, amount_inr, balance_after, ref_id, meta_json, created_at)
              VALUES (?, 'order', ?, 0, ?, '{}', ?)`).run(userId, -paid, id, now);
  // Give the wallet that money back into the books, as if the customer had deposited it.
  db.prepare('UPDATE users SET wallet_balance = wallet_balance + 0, total_spent_inr = total_spent_inr + ? WHERE id=?').run(paid, userId);
  return { id, ref, user_id: userId };
}
const orderRow = (id) => db.prepare('SELECT status FROM orders WHERE id=?').get(id);
const refundRows = (id) => db.prepare("SELECT amount_inr FROM transactions WHERE type='refund' AND ref_id=?").all(id);

console.log('\nAccess and input');
t('a client cannot refund an order', () => {
  const o = makeOrder();
  expectCode(() => R.refundOrderManually({ db, admin: client, orderId: o.id, mode: 'full', reason: 'test reason' }), 'FORBIDDEN');
  assert.equal(refundRows(o.id).length, 0);
});
t('a reason shorter than 3 characters is refused', () => {
  const o = makeOrder();
  expectCode(() => R.refundOrderManually({ db, admin, orderId: o.id, mode: 'full', reason: 'x' }), 'BAD_REASON');
});
t('an unknown mode is refused', () => {
  const o = makeOrder();
  expectCode(() => R.refundOrderManually({ db, admin, orderId: o.id, mode: 'half', reason: 'test reason' }), 'BAD_MODE');
});

console.log('\nFull refund');
t('full refund credits exactly what was paid, once, and marks the order REFUNDED', () => {
  const o = makeOrder({ paid: 10000 });
  const w0 = wallet(), s0 = spent();
  const out = R.refundOrderManually({ db, admin, orderId: o.id, mode: 'full', reason: 'Customer asked for money back' });
  assert.equal(out.refunded_paise, 10000);
  assert.equal(out.status, 'REFUNDED');
  assert.equal(wallet(), w0 + 10000);
  assert.equal(spent(), s0 - 10000);
  assert.equal(orderRow(o.id).status, 'REFUNDED');
  assert.equal(refundRows(o.id).length, 1);
});
t('a second full refund is refused and credits nothing', () => {
  const o = makeOrder({ paid: 5000 });
  R.refundOrderManually({ db, admin, orderId: o.id, mode: 'full', reason: 'First refund' });
  const w0 = wallet();
  expectCode(() => R.refundOrderManually({ db, admin, orderId: o.id, mode: 'full', reason: 'Second refund' }), 'ALREADY_REFUNDED');
  assert.equal(wallet(), w0);
  assert.equal(refundRows(o.id).length, 1);
});
t('full refund works on a PENDING order and does not touch the supplier (status goes to REFUNDED)', () => {
  const o = makeOrder({ status: 'PENDING', paid: 2000 });
  const out = R.refundOrderManually({ db, admin, orderId: o.id, mode: 'full', reason: 'Order cannot be delivered' });
  assert.equal(out.refunded_paise, 2000);
  assert.equal(orderRow(o.id).status, 'REFUNDED');
});

console.log('\nPartial refund');
t('a partial refund credits only the amount typed and keeps the order status', () => {
  const o = makeOrder({ status: 'PARTIAL', paid: 10000, remains: 40 });
  const w0 = wallet();
  const out = R.refundOrderManually({ db, admin, orderId: o.id, mode: 'partial', amountPaise: 3000, reason: 'Half delivered' });
  assert.equal(out.refunded_paise, 3000);
  assert.equal(out.refunded_total_paise, 3000);
  assert.equal(out.status, 'PARTIAL');
  assert.equal(wallet(), w0 + 3000);
  assert.equal(orderRow(o.id).status, 'PARTIAL');
  assert.equal(R.refundableAfterPaid(db, { id: o.id, user_id: userId }), 7000);
});
t('a partial refund above what is still refundable is refused', () => {
  const o = makeOrder({ status: 'PARTIAL', paid: 10000 });
  R.refundOrderManually({ db, admin, orderId: o.id, mode: 'partial', amountPaise: 3000, reason: 'First part' });
  expectCode(() => R.refundOrderManually({ db, admin, orderId: o.id, mode: 'partial', amountPaise: 8000, reason: 'Too much' }), 'AMOUNT_TOO_HIGH');
});
t('partial refunds that add up to the price mark the order REFUNDED', () => {
  const o = makeOrder({ status: 'PARTIAL', paid: 10000 });
  R.refundOrderManually({ db, admin, orderId: o.id, mode: 'partial', amountPaise: 4000, reason: 'Part one' });
  const out = R.refundOrderManually({ db, admin, orderId: o.id, mode: 'partial', amountPaise: 6000, reason: 'Part two' });
  assert.equal(out.refunded_total_paise, 10000);
  assert.equal(out.status, 'REFUNDED');
  expectCode(() => R.refundOrderManually({ db, admin, orderId: o.id, mode: 'partial', amountPaise: 1, reason: 'Extra' }), 'ALREADY_REFUNDED');
});
t('a partial amount of zero, a decimal or a negative is refused', () => {
  const o = makeOrder({ paid: 10000 });
  for (const bad of [0, -5, 12.5, 'abc', undefined]) {
    expectCode(() => R.refundOrderManually({ db, admin, orderId: o.id, mode: 'partial', amountPaise: bad, reason: 'bad amount' }), 'BAD_AMOUNT');
  }
  assert.equal(refundRows(o.id).length, 0);
});

console.log('\nStates that must not be refunded here');
t('a SUBMITTING order is refused until it settles', () => {
  const o = makeOrder({ status: 'SUBMITTING', paid: 1000 });
  expectCode(() => R.refundOrderManually({ db, admin, orderId: o.id, mode: 'full', reason: 'Too early' }), 'BAD_STATUS');
  assert.equal(orderRow(o.id).status, 'SUBMITTING');
});
t('an AMBIGUOUS order is refused, so a supplier that did accept it cannot be double-paid', () => {
  const o = makeOrder({ status: 'AMBIGUOUS', paid: 1000 });
  expectCode(() => R.refundOrderManually({ db, admin, orderId: o.id, mode: 'full', reason: 'Unresolved' }), 'BAD_STATUS');
});
t('a rejected order is refused because it was already refunded when rejected', () => {
  const o = makeOrder({ status: 'REJECTED', paid: 1000 });
  expectCode(() => R.refundOrderManually({ db, admin, orderId: o.id, mode: 'full', reason: 'Already done' }), 'BAD_STATUS');
});
t('an order with no checkout debit has nothing to refund', () => {
  const o = makeOrder({ paid: 1000 });
  db.prepare("DELETE FROM transactions WHERE type='order' AND ref_id=?").run(o.id);
  expectCode(() => R.refundOrderManually({ db, admin, orderId: o.id, mode: 'full', reason: 'No debit' }), 'NO_DEBIT');
});
t('an unknown order is not found', () => {
  expectCode(() => R.refundOrderManually({ db, admin, orderId: 999999, mode: 'full', reason: 'Missing' }), 'NOT_FOUND');
});

console.log('\nOther refund paths cannot pay twice');
t('a supplier refund candidate cannot be approved after a manual full refund', () => {
  const o = makeOrder({ status: 'PARTIAL', paid: 10000 });
  db.prepare(`INSERT INTO refund_candidates (order_id, user_id, provider_id, status, remains, quantity, user_paid_paise, supplier_base,
              supplier_refund, supplier_refund_source, suggested_paise, credited_paise, created_at, updated_at)
              VALUES (?, ?, NULL, 'pending', 50, 100, 10000, 2000, 1000, 'status', 5000, 0, 0, 0)`).run(o.id, userId);
  const candId = Number(db.prepare('SELECT id FROM refund_candidates WHERE order_id=?').get(o.id).id);
  R.refundOrderManually({ db, admin, orderId: o.id, mode: 'full', reason: 'Manual full' });
  const w0 = wallet();
  assert.throws(() => C.approveRefundCandidate(db, candId, { adminId: admin.id }), /more than|still refundable|₹0/);
  assert.equal(wallet(), w0);
});
t('the same guard applies to a pending candidate for a partly refunded order', () => {
  const o = makeOrder({ status: 'PARTIAL', paid: 10000 });
  R.refundOrderManually({ db, admin, orderId: o.id, mode: 'partial', amountPaise: 9000, reason: 'Most of it' });
  db.prepare(`INSERT INTO refund_candidates (order_id, user_id, provider_id, status, remains, quantity, user_paid_paise, supplier_base,
              supplier_refund, supplier_refund_source, suggested_paise, credited_paise, created_at, updated_at)
              VALUES (?, ?, NULL, 'pending', 50, 100, 10000, 2000, 1000, 'status', 5000, 0, 0, 0)`).run(o.id, userId);
  const candId = Number(db.prepare('SELECT id FROM refund_candidates WHERE order_id=?').get(o.id).id);
  assert.throws(() => C.approveRefundCandidate(db, candId, { adminId: admin.id, amountPaise: 5000 }), /more than/);
});

console.log(`\nManual order refunds: ${passed} passed, ${failed} failed`);
rmSync(TEST_DIR, { recursive: true, force: true });
if (failed) process.exitCode = 1;
