// ---------------------------------------------------------------------------
// Supplier reply shapes: orders must never be stuck in Verifying for a knowable outcome.
// MOCKED suppliers only: no network, no real supplier orders, no money moved
// outside a throwaway SQLite file.
//   run: node scripts/test-supplier-reply-shapes.mjs
// ---------------------------------------------------------------------------
import assert from 'node:assert';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = mkdtempSync(path.join(tmpdir(), 'reply-shapes-'));
const SECRET = 'SUPPLIER-SECRET-KEY-7f3a';
process.env.DB_FILE = path.join(TEST_DIR, 'shapes.db');
process.env.DATABASE_URL = '';
process.env.SMM_TEST = '';
process.env.NODE_ENV = '';
process.env.ADMIN_EMAIL_1 = 'lifecycle-admin@test.dev';
process.env.ADMIN_PASSWORD_1 = 'lifecycle-admin-pass-1';
process.env.SESSION_SECRET = 'lifecycle-session-secret';

// Any real network attempt is a test failure.
let unexpectedFetch = 0;
const realFetch = globalThis.fetch;
let reply = () => { unexpectedFetch++; throw new Error('network disabled in tests'); };
globalThis.fetch = async (...a) => reply(...a);

const { getDb } = await import(path.join(ROOT, 'server', 'db.js'));
const { registerProviderAdapter } = await import(path.join(ROOT, 'server', 'lib/provider.js'));
const orderRouter = await import(path.join(ROOT, 'server', 'lib/orderRouter.js'));
const L = await import(path.join(ROOT, 'server', 'lib/orderLifecycle.js'));
const { computePricing } = await import(path.join(ROOT, 'server', 'lib/money.js'));
const smmpostFactory = (await import(path.join(ROOT, 'server', 'lib/providers/smmpost.js'))).default;
const { orderWithService, userOrders } = orderRouter;

const db = getDb();
if (db.isPg) throw new Error('test-order-lifecycle must run on the temporary SQLite file');

// ---- mock supplier ----------------------------------------------------------
const defaultBehaviour = () => ({ id: `S-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, status: 'PENDING', charge: 1, currency: 'USD' });
let behaviour = defaultBehaviour;
let supplierCalls = 0;
registerProviderAdapter('mockprov', () => ({
  kind: 'mock',
  async placeOrder(args) { supplierCalls++; return behaviour(args); },
  async cancel() { return {}; },
}));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const refused = (category = 'provider_rejected', msg = 'Supplier refused the order') =>
  Object.assign(new Error(msg), { kind: 'rejected', category });
const unknownOutcome = (category = 'ambiguous', msg = 'supplier outcome unknown') =>
  Object.assign(new Error(msg), { kind: 'unknown', category });

// ---- fixtures ---------------------------------------------------------------
db.prepare("INSERT INTO categories (name, slug) VALUES ('Lifecycle', 'lifecycle-test')").run();
const CATEGORY_ID = db.prepare("SELECT id FROM categories WHERE slug='lifecycle-test'").get().id;
const admin = { id: 1, email: 'lifecycle-admin@test.dev', role: 'admin' };
const notAdmin = { id: 2, email: 'customer@test.dev', role: 'client' };
const impostor = { id: 3, email: 'impostor@test.dev', role: 'admin' };

function makeProvider({ active = 1, name = 'Mock Supplier', adapter = 'mockprov', apiKey = SECRET } = {}) {
  const now = Date.now();
  const id = Number(db.prepare(
    `INSERT INTO providers (name, adapter, api_url, api_key, active, balance, currency, markup_type, markup_value, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).run(name, adapter, 'https://supplier.invalid/api', apiKey, active, 100000, 'USD', 'percent', 25, now, now).lastInsertRowid);
  return db.prepare('SELECT * FROM providers WHERE id=?').get(id);
}
function makeService(provider, { rate = 10, adminRate = 14, min = 10, max = 1000, status = 1 } = {}) {
  // cost_inr = the INR cost, refreshed now; adminRate defaults above the 35% minimum (13.5).
  const id = Number(db.prepare(
    `INSERT INTO services (category_id, provider_id, provider_service_id, name, provider_rate, admin_rate, cost_inr, cost_checked_at, type, min, max, refill, cancel, status, created_at)
     VALUES (?,?,?,?,?,?,?,?,'Default',?,?,0,0,?,?)`
  ).run(CATEGORY_ID, provider.id, `svc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, 'Lifecycle Service',
    rate, adminRate, rate, Date.now(), min, max, status, Date.now()).lastInsertRowid);
  return db.prepare('SELECT * FROM services WHERE id=?').get(id);
}
let userSeq = 0;
function makeUser(balance) {
  const email = `lc-user-${++userSeq}-${process.pid}@test.dev`;
  db.prepare(
    `INSERT INTO users (email, password_hash, role, name, wallet_balance, total_spent_inr, status, no_profit, created_at)
     VALUES (?,?,'client','LC',?,0,'active',0,?)`
  ).run(email, 'x', balance, Date.now());
  return db.prepare('SELECT * FROM users WHERE email=?').get(email);
}
const U = (id) => db.prepare('SELECT * FROM users WHERE id=?').get(id);
const wallet = (id) => Number(U(id).wallet_balance);
const ledger = (id) => Number(db.prepare('SELECT COALESCE(SUM(amount_inr),0) s FROM transactions WHERE user_id=?').get(id).s);
const count = (sql, ...args) => Number(db.prepare(sql).get(...args).c);
const refundRows = (id) => count("SELECT COUNT(*) c FROM transactions WHERE user_id=? AND type='refund'", id);
const orderBy = (sqlWhere, ...args) => db.prepare(`SELECT * FROM orders WHERE ${sqlWhere} ORDER BY id DESC LIMIT 1`).get(...args);
const finalFor = (service, qty = service.min, couponCode = null) =>
  orderRouter.quoteOrder({ serviceId: service.id, quantity: qty, couponCode, noProfit: false }).final;
const place = (user, service, link, extra = {}) =>
  orderRouter.placeOrder({ user, serviceId: service.id, link, quantity: service.min, ...extra });
async function outcome(p) {
  try { return { ok: true, value: await p }; } catch (e) { return { ok: false, error: e }; }
}
const alertsLogged = () => db.prepare("SELECT action, detail FROM security_logs WHERE action LIKE 'supplier_%'").all();

// ---- runner -----------------------------------------------------------------
let pass = 0;
let fail = 0;
async function t(name, fn) {
  supplierCalls = 0;
  behaviour = defaultBehaviour;
  try { await fn(); pass++; console.log(`  PASS  ${name}`); }
  catch (e) { fail++; console.log(`  FAIL  ${name}\n        ${String(e.message).split('\n').slice(0, 6).join(' / ')}`); }
}

const J = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers });
const H = (text, status) => new Response(text, { status });
const smm = () => makeProvider({ adapter: 'smmpost', name: 'Panel' });
console.log('Supplier reply shape tests (mocked HTTP, throwaway SQLite)');

for (const [label, body] of [
  ['{"order": 123}', { order: 123 }],
  ['{"order_id": "A-9"}', { order_id: 'A-9' }],
  ['{"orderId": 55}', { orderId: 55 }],
  ['{"data":{"order":77}}', { data: { order: 77 } }],
  ['{"order_refference": "R1"}', { order_refference: 'R1' }],
]) {
  await t(`accepted shape ${label}: order recorded, not Verifying`, async () => {
    const p = smm(); const s = makeService(p); const u = makeUser(500000);
    reply = () => J(body);
    const order = await place(U(u.id), s, 'https://instagram.com/shape');
    assert.ok(['PENDING', 'IN_PROGRESS'].includes(order.status), order.status);
    assert.ok(orderBy('user_id=?', u.id).provider_order_id);
  });
}
await t('HTTP 429: parked as a normal Pending order (queue), charged once, never AMBIGUOUS', async () => {
  const p = smm(); const s = makeService(p); const u = makeUser(500000);
  reply = () => J({ error: 'Too many requests' }, 429, { 'Retry-After': '5' });
  const final = finalFor(s);
  const order = await place(U(u.id), s, 'https://instagram.com/rl');
  assert.strictEqual(order.status, 'PENDING');
  assert.strictEqual(wallet(u.id), 500000 - final);
  const q = db.prepare('SELECT * FROM supplier_queue WHERE order_id=?').get(order.id);
  assert.strictEqual(q.status, 'waiting'); assert.strictEqual(q.last_error, 'rate_limited');
  assert.strictEqual(count("SELECT COUNT(*) c FROM transactions WHERE user_id=? AND type='refund'", u.id), 0);
});
await t('queued rate-limited order is retried later and then accepted', async () => {
  const { processSupplierQueue } = await import(path.join(ROOT, 'server', 'lib/supplierQueue.js'));
  const p = smm(); const s = makeService(p); const u = makeUser(500000);
  reply = () => J({ error: 'Too many requests' }, 429);
  const order = await place(U(u.id), s, 'https://instagram.com/rl2');
  db.prepare("UPDATE supplier_queue SET next_attempt_at=0 WHERE order_id=?").run(order.id);
  reply = () => J({ order: 4242 });
  const r = await processSupplierQueue({ db });
  assert.ok(r.done >= 1 && r.held === 0, JSON.stringify(r));
  assert.strictEqual(orderBy('user_id=?', u.id).provider_order_id, '4242');
});
await t('blocked/HTML 403 reply: definite refusal, refunded exactly once, not Verifying', async () => {
  const p = smm(); const s = makeService(p); const u = makeUser(500000);
  reply = () => H('<html>Access denied</html>', 403);
  const res = await outcome(place(U(u.id), s, 'https://instagram.com/blk'));
  assert.ok(!res.ok && res.error.code === 'PROVIDER_ERROR', String(res.error && res.error.code));
  assert.strictEqual(wallet(u.id), 500000); assert.strictEqual(refundRows(u.id), 1);
  assert.strictEqual(orderBy('user_id=?', u.id).status, 'REJECTED');
});
await t('real timeout / 5xx still held as unknown (money untouched) with a reason for admins', async () => {
  const p = smm(); const s = makeService(p); const u = makeUser(500000);
  reply = () => H('Bad gateway', 502);
  const res = await outcome(place(U(u.id), s, 'https://instagram.com/gw'));
  assert.ok(!res.ok && res.error.name === 'OrderVerifyingError' || res.error.code === 'VERIFYING' || /verif/i.test(String(res.error.message)), String(res.error && res.error.message));
  const o = orderBy('user_id=?', u.id);
  assert.strictEqual(o.status, 'AMBIGUOUS'); assert.strictEqual(o.tracking_error, 'http_5xx'); assert.strictEqual(refundRows(u.id), 0);
});


assert.strictEqual(unexpectedFetch, 0, `no real network call may be attempted (${unexpectedFetch})`);
globalThis.fetch = realFetch;
rmSync(TEST_DIR, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
