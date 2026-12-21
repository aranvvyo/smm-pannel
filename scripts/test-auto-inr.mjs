// Mocked-transport checks for the automatic INR gateway. No network, no real
// gateway: this proves OUR safety rules, not the partner's behaviour.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { initializeAutoInr, createAutoPayment, processAutoWebhook, refreshAutoDeposit, validSignature, amountToPaise, autoInrSettings } from '../server/lib/autoInr.js';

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
const statusTransport = async (url) => { assert.match(url, /checkout-status/); return { ok: true, json: async () => status }; };

// create + reuse
const a = await createAutoPayment(db, dep(1), settings, gw('OID1', '101.00'));
assert.equal(a.order_id, 'OID1');
let called = 0;
assert.equal((await createAutoPayment(db, dep(1), settings, async () => { called++; throw new Error('no'); })).order_id, 'OID1');
assert.equal(called, 0);
// inconsistent create responses are rejected
await assert.rejects(createAutoPayment(db, dep(2), settings, gw('OID2', '99.00')), /inconsistent/);
await assert.rejects(createAutoPayment(db, dep(2), settings, gw('OID2', '201.00', '205.00')), /inconsistent/);
await assert.rejects(createAutoPayment(db, dep(2), { ...settings, enabled: false }, gw('OID2', '201.00')));
assert.equal(amountToPaise('1.001'), null);
assert.equal(amountToPaise('1e2'), null);

const sign = (obj, key = KEY) => { const raw = Buffer.from(JSON.stringify(obj)); return [raw, createHmac('sha256', key).update(raw).digest('hex')]; };
const ev = { event: 'payment.success', status: 'success', order_id: 'OID1', utr: '123456789012', amount: '101.00', payable_amount: '101.00' };

// signature handling
assert.equal(validSignature(Buffer.from('{}'), 'zz', KEY), false);
let [raw] = sign(ev);
assert.equal((await processAutoWebhook(db, raw, '0'.repeat(64), settings, statusTransport)).status, 401);
assert.equal((await processAutoWebhook(db, raw, undefined, settings, statusTransport)).status, 401);
[raw] = sign(ev, 'other-key');
assert.equal((await processAutoWebhook(db, raw, sign(ev, 'other-key')[1], settings, statusTransport)).status, 401);
assert.equal(bal(), 500);

// valid signature but partner does not confirm -> no credit
[raw] = sign(ev);
let sig = sign(ev)[1];
status = { status: 'pending' };
assert.equal((await processAutoWebhook(db, raw, sig, settings, statusTransport)).status, 409);
assert.equal(bal(), 500);
// amount mismatch
const bad = sign({ ...ev, amount: '5.00', payable_amount: '5.00' });
status = { status: 'success', order_id: 'OID1', utr: '123456789012', amount: '101.00' };
assert.equal((await processAutoWebhook(db, bad[0], bad[1], settings, statusTransport)).status, 409);
// bad utr
const noutr = sign({ ...ev, utr: 'abc' });
assert.equal((await processAutoWebhook(db, noutr[0], noutr[1], settings, statusTransport)).status, 400);
// unknown order
const unk = sign({ ...ev, order_id: 'NOPE1' });
assert.equal((await processAutoWebhook(db, unk[0], unk[1], settings, statusTransport)).status, 404);
// crediting paused
assert.equal((await processAutoWebhook(db, raw, sig, { ...settings, autoCredit: false }, statusTransport)).status, 503);
assert.equal(bal(), 500);

// success: credit once, replay safe
let r = await processAutoWebhook(db, raw, sig, settings, statusTransport);
assert.equal(r.credited, true);
assert.equal(bal(), 10500);
r = await processAutoWebhook(db, raw, sig, settings, statusTransport);
assert.equal(r.credited, false);
assert.equal(bal(), 10500);
assert.equal(dep(1).status, 'verified');
assert.equal(db.prepare('SELECT COUNT(*) c FROM transactions').get().c, 1);

// same UTR on another deposit is refused
await createAutoPayment(db, dep(2), settings, gw('OID2', '201.00'));
status = { status: 'success', order_id: 'OID2', utr: '123456789012', amount: '201.00' };
const reuse = sign({ ...ev, order_id: 'OID2', amount: '201.00', payable_amount: '201.00' });
assert.equal((await processAutoWebhook(db, reuse[0], reuse[1], settings, statusTransport)).status, 409);
assert.equal(bal(), 10500);

// polling path credits a genuinely successful order, throttled
status = { status: 'success', order_id: 'OID2', utr: '223456789012', amount: '201.00' };
const t0 = Date.now() + 60_000;
assert.equal((await refreshAutoDeposit(db, 2, settings, statusTransport, t0)).credited, true);
assert.equal(bal(), 30500);
assert.equal((await refreshAutoDeposit(db, 2, settings, statusTransport, t0 + 1)).checked, false);

// closed deposit: payment on an already-verified deposit never credits
db.prepare("INSERT INTO auto_inr_payments (order_id,deposit_id,upi_intent,amount_paise,payable_paise,expires_at,created_at) VALUES ('OID4',4,'upi://pay?pa=x@y&am=1',40100,40100,?,?)").run(Date.now() + 1e6, Date.now());
status = { status: 'success', order_id: 'OID4', utr: '323456789012', amount: '401.00' };
const closed = sign({ ...ev, order_id: 'OID4', utr: '323456789012', amount: '401.00', payable_amount: '401.00' });
assert.equal((await processAutoWebhook(db, closed[0], closed[1], settings, statusTransport)).credited, false);
assert.equal(bal(), 30500);

// settings: off without a key; key never in the client view
assert.equal(autoInrSettings({}).enabled, false);
const view = JSON.stringify(db.prepare('SELECT * FROM auto_inr_payments').all());
assert.ok(!view.includes(KEY));
db.close();
console.log('Automatic INR checks passed (mocked): signatures, partner confirmation, exact amounts, UTR dedupe, single credit, closed deposits, polling, paused credit.');
