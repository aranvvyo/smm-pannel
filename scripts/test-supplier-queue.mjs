// Supplier queue: an order the supplier cannot fund waits, the customer sees a
// normal Pending order, and it is submitted once the supplier is topped up.
// Real temp database; the supplier is a stub whose outcome the test controls.
// Run: node --import ./scripts/support/register-dotenv-stub.mjs scripts/test-supplier-queue.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = mkdtempSync(path.join(tmpdir(), 'supplier-queue-'));
process.env.DB_FILE = path.join(DIR, 'queue.db');
process.env.ADMIN_EMAIL_1 = 'admin@example.test';
process.env.ADMIN_PASSWORD_1 = 'not-a-real-password-test-only';

const { getDb } = await import(path.join(ROOT, 'server', 'db.js'));
const { placeOrder, syncOrderStatuses } = await import(path.join(ROOT, 'server', 'lib', 'orderRouter.js'));
const Q = await import(path.join(ROOT, 'server', 'lib', 'supplierQueue.js'));
const { registerProviderAdapter } = await import(path.join(ROOT, 'server', 'lib', 'provider.js'));

let passed = 0, failed = 0;
const ta = async (name, fn) => {
  try { await fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); }
};

// Supplier stub. `mode` decides what placeOrder does; every call is counted.
let mode = 'nofunds';
let placeCalls = 0;
let statusCalls = 0;
const fundErr = () => Object.assign(new Error('not enough funds (supplier text)'), { kind: 'rejected', category: 'insufficient_supplier_funds' });
registerProviderAdapter('queuefake', () => ({
  kind: 'mock',
  async placeOrder() {
    placeCalls++;
    if (mode === 'nofunds') throw fundErr();
    if (mode === 'otherreject') throw Object.assign(new Error('bad link'), { kind: 'rejected', category: 'provider_rejected' });
    if (mode === 'unknown') throw new Error('socket hang up');
    return { id: `S${placeCalls}`, status: 'PENDING', charge: 4, currency: 'INR' };
  },
  async orderStatus() { statusCalls++; return { status: 'IN_PROGRESS' }; },
  async cancel() { return {}; },
  async balance() { return { balance: mode === 'nofunds' ? 0 : 1000, currency: 'INR' }; },
}));

const db = getDb();
db.prepare("INSERT INTO users (email,password_hash,role,name,created_at,wallet_balance) VALUES ('buyer@example.test','x','client','Buyer',0,1000000)").run();
const buyer = db.prepare("SELECT id, email, role, wallet_balance FROM users WHERE email='buyer@example.test'").get();
// The seeded admin account (ADMIN_EMAIL_1); assertAdmin also checks the config list.
const admin = db.prepare("SELECT id, email, role FROM users WHERE email='admin@example.test'").get();
db.prepare("INSERT INTO categories (name,slug) VALUES ('IG','cat-ig-queue')").run();
const cat = Number(db.prepare("SELECT id FROM categories WHERE slug='cat-ig-queue'").get().id);
db.prepare("INSERT INTO providers (name,adapter,currency,active,created_at,updated_at) VALUES ('QueueProv','queuefake','INR',1,0,0)").run();
const prov = Number(db.prepare("SELECT id FROM providers WHERE name='QueueProv'").get().id);
const NOW = Date.now();
db.prepare(`INSERT INTO services (category_id,provider_id,provider_service_id,name,provider_rate,admin_rate,cost_inr,cost_checked_at,min,max,refill,cancel,status,created_at)
            VALUES (?,?,?,?,10,20,10,?,10,1000,0,0,1,0)`).run(cat, prov, 'PQ1', 'Instagram Likes [Instant]', NOW);
const svc = Number(db.prepare("SELECT id FROM services WHERE provider_service_id='PQ1'").get().id);

const wallet = () => Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(buyer.id).wallet_balance);
const orderRow = (ref) => db.prepare('SELECT * FROM orders WHERE order_ref=?').get(ref);
const queueRow = (orderId) => db.prepare('SELECT * FROM supplier_queue WHERE order_id=?').get(orderId);
const refundsFor = (orderId) => db.prepare("SELECT COUNT(*) c FROM transactions WHERE type='refund' AND ref_id=?").get(orderId).c;

let firstOrder;
console.log('\ncustomer experience');
await ta('an unfunded supplier does not fail the customer order', async () => {
  mode = 'nofunds';
  const before = wallet();
  firstOrder = await placeOrder({ user: buyer, serviceId: svc, link: 'https://instagram.com/a', quantity: 100 });
  assert.ok(firstOrder && firstOrder.id, 'order should be returned as normal');
  assert.equal(firstOrder.status, 'PENDING', 'customer sees Pending');
  assert.ok(wallet() < before, 'payment stays reserved, not refunded');
});
await ta('the customer-facing order reveals nothing about the supplier or its balance', async () => {
  const text = JSON.stringify(firstOrder);
  assert.equal(/fund|balance|insufficient|supplier/i.test(text), false, `leaked: ${text.slice(0, 200)}`);
});

const o1 = orderRow(firstOrder.order_ref);
await ta('the order is parked with no supplier reference and a waiting queue row', async () => {
  assert.equal(o1.provider_order_id, null);
  assert.equal(o1.status, 'PENDING');
  const q = queueRow(o1.id);
  assert.equal(q.status, 'waiting');
  assert.equal(q.last_error, 'insufficient_supplier_funds');
});
await ta('the status sync does not contact the supplier for a queued order', async () => {
  const before = statusCalls;
  await syncOrderStatuses();
  assert.equal(statusCalls, before);
});

console.log('\nretry and top-up');
await ta('a pass before the retry time does not contact the supplier', async () => {
  const before = placeCalls;
  mode = 'nofunds';
  const t0 = Date.now();
  const r = await Q.processSupplierQueue({ db, now: t0 });
  assert.equal(r.attempted, 1, 'the first due attempt runs');
  const again = await Q.processSupplierQueue({ db, now: t0 + 30_000 });
  assert.equal(again.attempted, 0, 'still inside the backoff window');
  assert.equal(placeCalls, before + 1);
});
await ta('still unfunded: the order goes back to the queue, still Pending, nothing refunded', async () => {
  const w = wallet();
  const q = queueRow(o1.id);
  assert.equal(q.status, 'waiting');
  assert.ok(q.next_attempt_at > NOW, 'next attempt pushed out');
  assert.equal(orderRow(firstOrder.order_ref).status, 'PENDING');
  assert.equal(wallet(), w);
  assert.equal(refundsFor(o1.id), 0);
});
await ta('after the supplier is topped up, the order is submitted once', async () => {
  mode = 'accept';
  const before = placeCalls;
  const later = Date.now() + 3 * 60 * 60 * 1000;
  const r = await Q.processSupplierQueue({ db, now: later });
  assert.equal(r.done, 1);
  assert.equal(placeCalls, before + 1);
  const o = orderRow(firstOrder.order_ref);
  assert.ok(o.provider_order_id && o.provider_order_id.startsWith('S'), 'supplier reference recorded');
  assert.equal(queueRow(o1.id).status, 'done');
});
await ta('the accepted order is not charged or submitted a second time', async () => {
  const w = wallet();
  const before = placeCalls;
  await Q.processSupplierQueue({ db, now: Date.now() + 9 * 60 * 60 * 1000 });
  assert.equal(placeCalls, before, 'no second supplier call');
  assert.equal(wallet(), w, 'no second debit');
});

console.log('\nother outcomes');
let secondOrder;
await ta('a real refusal for another reason refunds exactly once', async () => {
  mode = 'nofunds';
  secondOrder = await placeOrder({ user: buyer, serviceId: svc, link: 'https://instagram.com/b', quantity: 100 });
  const w = wallet();
  mode = 'otherreject';
  await Q.processSupplierQueue({ db, now: Date.now() + 9 * 60 * 60 * 1000 });
  const o = orderRow(secondOrder.order_ref);
  assert.equal(o.status, 'REJECTED');
  assert.equal(queueRow(o.id).status, 'failed');
  assert.equal(refundsFor(o.id), 1);
  assert.ok(wallet() > w, 'refund credited');
});
let thirdOrder;
await ta('an unknown outcome is held for admin review and never refunded automatically', async () => {
  mode = 'nofunds';
  thirdOrder = await placeOrder({ user: buyer, serviceId: svc, link: 'https://instagram.com/c', quantity: 100 });
  mode = 'unknown';
  await Q.processSupplierQueue({ db, now: Date.now() + 9 * 60 * 60 * 1000 });
  const o = orderRow(thirdOrder.order_ref);
  assert.equal(o.status, 'AMBIGUOUS');
  assert.equal(queueRow(o.id).status, 'held');
  assert.equal(refundsFor(o.id), 0);
});

console.log('\nadmin actions');
let fourthOrder;
await ta('admin retry-now only applies to waiting orders', async () => {
  mode = 'nofunds';
  fourthOrder = await placeOrder({ user: buyer, serviceId: svc, link: 'https://instagram.com/d', quantity: 100 });
  const o = orderRow(fourthOrder.order_ref);
  await Q.processSupplierQueue({ db, now: Date.now() + 9 * 60 * 60 * 1000 });
  assert.equal(Q.retryQueuedNow({ db, admin, orderId: o.id }), true);
  assert.equal(Q.retryQueuedNow({ db, admin, orderId: thirdOrder.id ?? orderRow(thirdOrder.order_ref).id }), false);
});
await ta('a non-admin cannot retry or cancel from the queue', async () => {
  const o = orderRow(fourthOrder.order_ref);
  assert.throws(() => Q.retryQueuedNow({ db, admin: buyer, orderId: o.id }));
  assert.throws(() => Q.cancelQueuedAndRefund({ db, admin: buyer, orderId: o.id }));
});
await ta('admin cancel refunds a queued order exactly once', async () => {
  const o = orderRow(fourthOrder.order_ref);
  const w = wallet();
  const first = Q.cancelQueuedAndRefund({ db, admin, orderId: o.id });
  assert.equal(first.ok, true);
  assert.equal(orderRow(fourthOrder.order_ref).status, 'REJECTED');
  assert.equal(refundsFor(o.id), 1);
  assert.ok(wallet() > w);
  const second = Q.cancelQueuedAndRefund({ db, admin, orderId: o.id });
  assert.equal(second.ok, false);
  assert.equal(refundsFor(o.id), 1, 'no second refund');
});

console.log('\nautomatic top-up detection');
await ta('a top-up is noticed without any refresh: the waiting order is resubmitted by the next pass', async () => {
  mode = 'nofunds';
  const o = await placeOrder({ user: buyer, serviceId: svc, link: 'https://example.test/topup', quantity: 100 });
  assert.equal(queueRow(o.id).status, 'waiting');
  // Still unfunded: a pass does not wake it.
  const r1 = await Q.processSupplierQueue({ db, now: Date.now() + 61_000 });
  assert.equal(r1.done, 0);
  mode = 'funded';
  const calls = placeCalls;
  const r2 = await Q.processSupplierQueue({ db, now: Date.now() + 130_000 }); // next balance check
  assert.equal(r2.done >= 1, true, 'resubmitted after the top-up');
  assert.equal(placeCalls, calls + 1, 'exactly one supplier call for it');
  assert.equal(queueRow(o.id).status, 'done');
  assert.notEqual(orderRow(o.order_ref).status, 'AMBIGUOUS');
});
await ta('Test Connection style wake makes waiting orders due at once', async () => {
  mode = 'nofunds';
  const o = await placeOrder({ user: buyer, serviceId: svc, link: 'https://example.test/wake', quantity: 100 });
  db.prepare('UPDATE supplier_queue SET next_attempt_at=? WHERE order_id=?').run(Date.now() + 900_000, o.id); // deep in its backoff
  assert.equal(Q.wakeProviderQueue(db, prov, Date.now() + 1000) >= 1, true);
  mode = 'funded';
  const r = await Q.processSupplierQueue({ db, now: Date.now() + 2000 });
  assert.equal(r.done >= 1, true);
  assert.equal(queueRow(o.id).status, 'done');
});

console.log('\nsupplier reply format');
await ta('a 200 reply with only a funds message is an unfunded refusal, not Verifying', async () => {
  await import(path.join(ROOT, 'server', 'lib', 'providers', 'smmpost.js'));
  const { createAdapter } = await import(path.join(ROOT, 'server', 'lib', 'provider.js'));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ status: 200, ok: true, text: async () => JSON.stringify({ message: 'Not enough funds in your balance' }) });
  try {
    const ad = createAdapter('smmpost', { api_url: 'https://supplier.example.test/api', api_key: 'k', currency: 'USD' });
    let err = null;
    try { await ad.placeOrder({ service: '1', link: 'https://x.test', quantity: 10 }); } catch (e) { err = e; }
    assert.ok(err, 'must throw');
    assert.equal(err.kind, 'rejected'); assert.equal(err.category, 'insufficient_supplier_funds');
  } finally { globalThis.fetch = realFetch; }
});

console.log(`\nsupplier queue tests: ${passed} passed, ${failed} failed`);
rmSync(DIR, { recursive: true, force: true });
if (failed) process.exitCode = 1;
