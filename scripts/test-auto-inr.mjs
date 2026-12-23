// Mocked-transport checks for the automatic INR gateway. No network, no real
// gateway: this proves OUR safety rules, not the partner's behaviour.
//
// The mocked status replies use the documented /api/verify-order.php shape:
//   { status: 'success', data: { order_id, payable_amount, utr, transaction_id } }
//   { status: 'pending' } / { status: 'expired' }
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  initializeAutoInr, createAutoPayment, processAutoWebhook, refreshAutoDeposit, reconcileAutoInr,
  validSignature, amountToPaise, autoInrSettings, fetchVerifiedStatus,
} from '../server/lib/autoInr.js';

const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, wallet_balance INTEGER);
CREATE TABLE inr_deposits (id INTEGER PRIMARY KEY, user_id INTEGER, order_id TEXT, total_paise INTEGER, credit_paise INTEGER, status TEXT, payment_ref TEXT UNIQUE, invoice_ref TEXT, verified_at INTEGER, verify_note TEXT);
CREATE TABLE transactions (user_id INTEGER,type TEXT,amount_inr INTEGER,balance_after INTEGER,ref_id INTEGER,meta_json TEXT,created_at INTEGER);
INSERT INTO users VALUES (1,500);
INSERT INTO inr_deposits (id,user_id,order_id,total_paise,credit_paise,status) VALUES
 (1,1,'ORD-1',10100,10000,'pending'),(2,1,'ORD-2',20100,20000,'pending'),(3,1,'ORD-3',30100,30000,'pending'),(4,1,'ORD-4',40100,40000,'verified');`);
initializeAutoInr(db);
const KEY = 'fixture-key-not-real';
const settings = { enabled: true, autoCredit: true, apiKey: KEY, publicUrl: 'https://store.invalid' };
const dep = (id) => db.prepare('SELECT * FROM inr_deposits WHERE id=?').get(id);
const bal = () => db.prepare('SELECT wallet_balance b FROM users WHERE id=1').get().b;

let status = { status: 'success', order_id: 'OID1', utr: '123456789012', amount: '101.00' };
const gw = (orderId, total, payable) => async (url, o) => {
  assert.equal(o.headers['X-Api-Key'], KEY);
  return { ok: true, json: async () => ({ status: 'success', data: { order_id: orderId, amount: total, payable_amount: payable ?? total, upi_intent: 'upi://pay?pa=x@y&pn=Shop&am=' + (payable ?? total), expires_at_ist: null } }) };
};
// Status transport: the authenticated verify-order endpoint only. The public
// checkout-status endpoint (no amount) must never be used to settle a payment.
const statusTransport = async (url) => {
  assert.match(url, /\/api\/verify-order\.php/);
  assert.match(url, /api_key=/);
  const body = status.data ? status : { status: status.status, data: status.status === 'success' ? status : undefined };
  return { ok: true, json: async () => body };
};

// ---- order creation -------------------------------------------------------
const a = await createAutoPayment(db, dep(1), settings, gw('OID1', '101.00'));
assert.equal(a.order_id, 'OID1');
let called = 0;
assert.equal((await createAutoPayment(db, dep(1), settings, async () => { called++; throw new Error('no'); })).order_id, 'OID1');
assert.equal(called, 0);
await assert.rejects(createAutoPayment(db, dep(2), settings, gw('OID2', '99.00')), /inconsistent/);
await assert.rejects(createAutoPayment(db, dep(2), settings, gw('OID2', '201.00', '205.00')), /inconsistent/);
await assert.rejects(createAutoPayment(db, dep(2), { ...settings, enabled: false }, gw('OID2', '201.00')));
assert.equal(amountToPaise('1.001'), null);
assert.equal(amountToPaise('1e2'), null);

// ---- verification reply parsing ------------------------------------------
const parsed = await fetchVerifiedStatus('OID1', settings, async () => ({
  ok: true,
  json: async () => ({ status: 'success', data: { order_id: 'OID1', payable_amount: '101.00', actual_paid_amount: '101.00', utr: '123456789012', transaction_id: 'FMP1' } }),
}));
assert.equal(parsed.status, 'success');
assert.equal(parsed.amount, '101.00');
assert.equal(parsed.utr, '123456789012');
assert.equal(parsed.transactionId, 'FMP1');
const parsedPublic = await fetchVerifiedStatus('OID1', settings, async () => ({
  ok: true, json: async () => ({ status: 'success', order_id: 'OID1', utr: '123456789012' }),
}));
assert.equal(parsedPublic.status, 'success');
assert.equal(parsedPublic.amount, undefined, 'no amount means no credit');

// ---- webhook signature ---------------------------------------------------
const sign = (obj, key = KEY) => { const raw = Buffer.from(JSON.stringify(obj)); return [raw, createHmac('sha256', key).update(raw).digest('hex')]; };
const ev = { event: 'payment.success', status: 'success', order_id: 'OID1', utr: '123456789012', amount: '101.00', payable_amount: '101.00' };

assert.equal(validSignature(Buffer.from('{}'), 'zz', KEY), false);
let [raw] = sign(ev);
assert.equal((await processAutoWebhook(db, raw, '0'.repeat(64), settings, statusTransport)).status, 401);
assert.equal((await processAutoWebhook(db, raw, undefined, settings, statusTransport)).status, 401);
[raw] = sign(ev, 'other-key');
assert.equal((await processAutoWebhook(db, raw, sign(ev, 'other-key')[1], settings, statusTransport)).status, 401);
assert.equal(bal(), 500);

// ---- decisions -----------------------------------------------------------
[raw] = sign(ev);
let sig = sign(ev)[1];
// gateway says pending -> nothing
status = { status: 'pending' };
let r0 = await processAutoWebhook(db, raw, sig, settings, statusTransport);
assert.equal(r0.credited, false);
assert.equal(r0.state, 'pending');
assert.equal(bal(), 500);
// gateway says expired -> nothing
status = { status: 'expired' };
r0 = await processAutoWebhook(db, raw, sig, settings, statusTransport);
assert.equal(r0.credited, false);
assert.equal(bal(), 500);
// gateway confirms but reports another amount -> review, no credit
status = { status: 'success', order_id: 'OID1', utr: '123456789012', payable_amount: '150.00' };
r0 = await processAutoWebhook(db, raw, sig, settings, statusTransport);
assert.equal(r0.state, 'requires-review');
assert.equal(bal(), 500);
assert.match(dep(1).verify_note, /expected/);
// gateway confirms but reports no amount -> review, no credit
status = { status: 'success', order_id: 'OID1', utr: '123456789012' };
r0 = await processAutoWebhook(db, raw, sig, settings, statusTransport);
assert.equal(r0.state, 'requires-review');
assert.equal(bal(), 500);
// gateway confirms without a bank reference -> no credit yet
status = { status: 'success', order_id: 'OID1', utr: null, payable_amount: '101.00' };
r0 = await processAutoWebhook(db, raw, sig, settings, statusTransport);
assert.equal(r0.state, 'requires-review');
assert.equal(bal(), 500);
// webhook UTR disagreeing with the gateway -> no credit
status = { status: 'success', order_id: 'OID1', utr: '999999999999', payable_amount: '101.00' };
r0 = await processAutoWebhook(db, raw, sig, settings, statusTransport);
assert.equal(r0.state, 'reference-mismatch');
assert.equal(bal(), 500);
// unknown order
const unk = sign({ ...ev, order_id: 'NOPE1' });
assert.equal((await processAutoWebhook(db, unk[0], unk[1], settings, statusTransport)).status, 404);
// crediting paused
status = { status: 'success', order_id: 'OID1', utr: '123456789012', payable_amount: '101.00' };
assert.equal((await processAutoWebhook(db, raw, sig, { ...settings, autoCredit: false }, statusTransport)).status, 503);
assert.equal(bal(), 500);

// ---- one credit only -----------------------------------------------------
r0 = await processAutoWebhook(db, raw, sig, settings, statusTransport);
assert.equal(r0.credited, true);
assert.equal(bal(), 10500);
assert.equal(dep(1).status, 'verified');
assert.equal(dep(1).payment_ref, '123456789012');
assert.equal(db.prepare('SELECT COUNT(*) c FROM transactions').get().c, 1);
assert.equal(db.prepare('SELECT gateway_txn_id t FROM auto_inr_payments WHERE order_id=?').get('OID1').t ?? null, null);
r0 = await processAutoWebhook(db, raw, sig, settings, statusTransport);
assert.equal(r0.credited, false);
assert.equal(bal(), 10500);
// concurrent-style repeat through the polling path
assert.equal((await refreshAutoDeposit(db, 1, settings, statusTransport, Date.now() + 60_000)).credited, false);
assert.equal(bal(), 10500);

// same UTR on another deposit is refused
await createAutoPayment(db, dep(2), settings, gw('OID2', '201.00'));
status = { status: 'success', order_id: 'OID2', utr: '123456789012', payable_amount: '201.00' };
const reuse = sign({ ...ev, order_id: 'OID2', amount: '201.00', payable_amount: '201.00' });
assert.equal((await processAutoWebhook(db, reuse[0], reuse[1], settings, statusTransport)).status, 409);
assert.equal(bal(), 10500);

// ---- polling path --------------------------------------------------------
status = { status: 'success', order_id: 'OID2', utr: '223456789012', payable_amount: '201.00', transaction_id: 'FMP2' };
const t0 = Date.now() + 60_000;
assert.equal((await refreshAutoDeposit(db, 2, settings, statusTransport, t0)).credited, true);
assert.equal(bal(), 30500);
assert.equal(db.prepare('SELECT gateway_txn_id t FROM auto_inr_payments WHERE order_id=?').get('OID2').t, 'FMP2');
assert.equal((await refreshAutoDeposit(db, 2, settings, statusTransport, t0 + 1)).checked, false);

// closed deposit: a payment on an already-verified deposit never credits
db.prepare("INSERT INTO auto_inr_payments (order_id,deposit_id,upi_intent,amount_paise,payable_paise,expires_at,created_at) VALUES ('OID4',4,'upi://pay?pa=x@y&am=1',40100,40100,?,?)").run(Date.now() + 1e6, Date.now());
status = { status: 'success', order_id: 'OID4', utr: '323456789012', payable_amount: '401.00' };
const closed = sign({ ...ev, order_id: 'OID4', utr: '323456789012', amount: '401.00', payable_amount: '401.00' });
assert.equal((await processAutoWebhook(db, closed[0], closed[1], settings, statusTransport)).credited, false);
assert.equal(bal(), 30500);

// ---- background reconciliation ------------------------------------------
// Third deposit: paid at the gateway, webhook never delivered.
await createAutoPayment(db, dep(3), settings, gw('OID3', '301.00'));
status = { status: 'pending' };
let sum = await reconcileAutoInr({ db, settings, transport: statusTransport, now: Date.now() + 120_000 });
assert.equal(sum.credited, 0);
assert.equal(bal(), 30500);
status = { status: 'success', order_id: 'OID3', utr: '423456789012', payable_amount: '301.00' };
sum = await reconcileAutoInr({ db, settings, transport: statusTransport, now: Date.now() + 240_000 });
assert.equal(sum.credited, 1);
assert.equal(bal(), 60500);
assert.equal(dep(3).status, 'verified');
// a second sweep changes nothing, and is throttled by last_checked_at
sum = await reconcileAutoInr({ db, settings, transport: statusTransport, now: Date.now() + 245_000 });
assert.equal(sum.credited, 0);
assert.equal(bal(), 60500);
assert.equal(db.prepare('SELECT COUNT(*) c FROM transactions').get().c, 3);
// disabled gateway does nothing
sum = await reconcileAutoInr({ db, settings: { ...settings, enabled: false }, transport: statusTransport, now: Date.now() + 300_000 });
assert.equal(sum.checked, 0);

// ---- configuration -------------------------------------------------------
assert.equal(autoInrSettings({}).enabled, false);
const view = JSON.stringify(db.prepare('SELECT * FROM auto_inr_payments').all());
assert.ok(!view.includes(KEY));
// --- paid a little less than asked: credit what was paid, in proportion ---
{
  db.prepare("INSERT INTO inr_deposits (id,user_id,order_id,total_paise,credit_paise,status) VALUES (20,1,'ORD-20',10100,10000,'pending'),(21,1,'ORD-21',10100,10000,'pending')").run();
  const mk = (id, oid) => db.prepare("INSERT INTO auto_inr_payments (order_id,deposit_id,upi_intent,amount_paise,payable_paise,expires_at,created_at) VALUES (?,?,'upi://pay?pa=x@y&am=1',10100,10100,?,?)").run(oid, id, Date.now() + 1e6, Date.now());
  mk(20, 'SHORT20'); mk(21, 'TINY21');
  const before = bal();
  const one = async (oid, amt, utr) => {
    const ev2 = { event: 'payment.success', status: 'success', order_id: oid, utr, payable_amount: amt };
    const [raw2, sig2] = sign(ev2);
    status = { status: 'success', order_id: oid, utr, payable_amount: amt };
    return processAutoWebhook(db, raw2, sig2, settings, statusTransport);
  };
  const r = await one('SHORT20', '100.98', '923456789012');   // 2 paise short
  assert.equal(r.credited, true);
  assert.equal(bal() - before, Math.floor((10000 * 10098) / 10100));
  assert.equal(JSON.parse(db.prepare("SELECT meta_json FROM transactions ORDER BY rowid DESC LIMIT 1").get().meta_json).underpaid, true);
  assert.equal((await one('SHORT20', '100.98', '923456789012')).credited, false);   // replay
  const r2 = await one('TINY21', '0.50', '923456789013');       // below the INR 1 floor
  assert.equal(r2.credited, false);
  assert.equal(dep(21).status, 'pending');
}

db.close();
console.log('Automatic INR checks passed (mocked): verify-order parsing, signatures, pending/expired, amount and reference guards, single credit, replay, polling, reconciliation, paused credit.');
