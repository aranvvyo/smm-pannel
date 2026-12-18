// Purchase success verification, one-time Google Ads conversions, avatar
// persistence and public ads config. Run: node scripts/test-purchase-success.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'success-avatar-'));
Object.assign(process.env, {
  DATABASE_URL: '', NODE_ENV: 'test', SMM_TEST: '1', DB_FILE: join(dir, 'test.db'),
  ADMIN_EMAIL_1: 'test-admin@test.invalid', ADMIN_PASSWORD_1: 'test-password-only',
  GOOGLE_ADS_ID: 'AW-TEST123', GOOGLE_ADS_PURCHASE_LABEL: 'TESTLABEL',
});
const { getDb } = await import('../server/db.js');
const { default: ordersRouter } = await import('../server/routes/client.orders.js');
const { default: authRouter } = await import('../server/routes/client.auth.js');
const { default: publicRouter } = await import('../server/routes/public.js');
const express = (await import('express')).default;
const cookieParser = (await import('cookie-parser')).default;

const db = getDb();
const user = db.prepare("SELECT * FROM users WHERE role='client' ORDER BY id LIMIT 1").get();
assert.ok(user, 'seed client exists');
const other = db.prepare("SELECT * FROM users WHERE role='client' AND id<>? ORDER BY id LIMIT 1").get()
  || db.prepare("INSERT INTO users(email,password_hash,role,wallet_balance,status,created_at) VALUES (?,?,?,?,?,?) RETURNING *")
    .get('other@test.invalid', 'x', 'client', 0, 'active', Date.now());
const service = db.prepare('SELECT * FROM services ORDER BY id LIMIT 1').get();
assert.ok(service, 'seed service exists');

const cookieFor = (u) => {
  const token = 'sess-' + randomUUID();
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)')
    .run(createHash('sha256').update(token).digest('hex'), u.id, Date.now() + 3600000, Date.now());
  return 'instasmm_session=' + token;
};
const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/api/auth', authRouter);
app.use('/api/orders', ordersRouter);
app.use('/api', publicRouter);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const ck = cookieFor(user);
const postJson = async (path, body, cookie = ck) => {
  const r = await fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
  });
  let data = null; try { data = await r.json(); } catch { /* ignore */ }
  return { status: r.status, data };
};

let seq = 0;
function mkOrder({ status = 'IN_PROGRESS', price = 1000, discount = 0, debit = 'match', owner = user, ref } = {}) {
  const now = Date.now();
  const orderRef = ref || `SUCC-${now}-${++seq}`;
  const id = db.prepare(
    `INSERT INTO orders(order_ref,user_id,service_id,provider_id,link,quantity,price_inr,base_cost_inr,discount_inr,status,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`
  ).get(orderRef, owner.id, service.id, service.provider_id, 'https://example.invalid', 1000, price, 0, discount, status, now, now).id;
  const paid = price - discount;
  if (debit === 'match') {
    db.prepare("INSERT INTO transactions(user_id,type,amount_inr,balance_after,ref_id,created_at) VALUES (?,?,?,?,?,?)")
      .run(owner.id, 'order', -paid, 0, id, now);
  } else if (typeof debit === 'number') {
    db.prepare("INSERT INTO transactions(user_id,type,amount_inr,balance_after,ref_id,created_at) VALUES (?,?,?,?,?,?)")
      .run(owner.id, 'order', debit, 0, id, now);
  }
  return { id, order_ref: orderRef };
}

let passed = 0, failed = 0;
const t = async (name, fn) => {
  try { await fn(); passed++; console.log('PASS  ' + name); }
  catch (e) { failed++; console.log('FAIL  ' + name + '\n      ' + String(e.message).split('\n')[0]); }
};

await t('ads config exposes id and label and is marked configured', async () => {
  const r = await fetch(base + '/api/ads-config');
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.configured, true);
  assert.equal(d.id, 'AW-TEST123');
  assert.equal(d.label, 'TESTLABEL');
});

await t('verified INR order returns receipt and a unique transaction id', async () => {
  const o = mkOrder({ price: 1500, discount: 500, status: 'IN_PROGRESS' });
  const r = await postJson('/api/orders/success/verify', { order_ref: o.order_ref, currency: 'INR' });
  assert.equal(r.status, 200);
  assert.equal(r.data.verified, true);
  assert.equal(r.data.order.value, '10.00');
  assert.equal(r.data.order.currency, 'INR');
  assert.equal(r.data.conversion.eligible, true);
  assert.equal(r.data.conversion.transaction_id, `SMM-${o.order_ref}`);
  assert.equal(r.data.conversion.tracked, false);
});

await t('claim records exactly one conversion; repeat claims are rejected', async () => {
  const o = mkOrder({ price: 1500, status: 'COMPLETED' });
  const first = await postJson('/api/orders/success/claim', { order_ref: o.order_ref, currency: 'INR' });
  assert.equal(first.status, 200);
  assert.equal(first.data.claimed, true);
  assert.equal(first.data.transaction_id, `SMM-${o.order_ref}`);
  const second = await postJson('/api/orders/success/claim', { order_ref: o.order_ref, currency: 'INR' });
  assert.equal(second.status, 200);
  assert.equal(second.data.claimed, false);
  assert.equal(second.data.tracked, true);
  const count = db.prepare('SELECT COUNT(*) c FROM purchase_conversions WHERE order_id=?').get(o.id).c;
  assert.equal(count, 1);
  const v = await postJson('/api/orders/success/verify', { order_ref: o.order_ref, currency: 'USD' });
  assert.equal(v.data.conversion.tracked, true);
  assert.equal(v.data.conversion.currency, 'INR');
  assert.equal(v.data.conversion.value, first.data.value);
});

await t('tiny INR totals keep a real value in USD and EUR', async () => {
  db.prepare("INSERT INTO settings(key,value) VALUES ('exchange_rate','100') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
  db.prepare("INSERT INTO settings(key,value) VALUES ('eur_inr_rate','110') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
  const o = mkOrder({ price: 45, status: 'IN_PROGRESS' });
  const usd = await postJson('/api/orders/success/verify', { order_ref: o.order_ref, currency: 'USD' });
  assert.equal(usd.data.order.currency, 'USD');
  assert.equal(usd.data.order.value, '0.0045');
  assert.ok(Number(usd.data.order.value) > 0);
  const eur = await postJson('/api/orders/success/verify', { order_ref: o.order_ref, currency: 'EUR' });
  assert.equal(eur.data.order.currency, 'EUR');
  assert.ok(Number(eur.data.order.value) > 0.004 && Number(eur.data.order.value) < 0.0042, eur.data.order.value);
  const claim = await postJson('/api/orders/success/claim', { order_ref: o.order_ref, currency: 'USD' });
  assert.equal(claim.data.claimed, true);
  assert.equal(claim.data.value, '0.0045');
  assert.equal(claim.data.currency, 'USD');
});

await t('same order cannot be claimed again in another currency', async () => {
  const o = mkOrder({ price: 2000, status: 'IN_PROGRESS' });
  const a = await postJson('/api/orders/success/claim', { order_ref: o.order_ref, currency: 'INR' });
  assert.equal(a.data.claimed, true);
  const b = await postJson('/api/orders/success/claim', { order_ref: o.order_ref, currency: 'USD' });
  assert.equal(b.data.claimed, false);
  assert.equal(b.data.currency, 'INR');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM purchase_conversions WHERE order_id=?').get(o.id).c, 1);
});

await t('pending order is verified as paid but not eligible for a conversion', async () => {
  const o = mkOrder({ status: 'PENDING', price: 500 });
  const v = await postJson('/api/orders/success/verify', { order_ref: o.order_ref, currency: 'INR' });
  assert.equal(v.data.verified, true);
  assert.equal(v.data.conversion.eligible, false);
  const c = await postJson('/api/orders/success/claim', { order_ref: o.order_ref, currency: 'INR' });
  assert.equal(c.status, 409);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM purchase_conversions WHERE order_id=?').get(o.id).c, 0);
});

await t('failed, rejected, cancelled, refunded and submitting orders never verify', async () => {
  for (const status of ['FAILED', 'REJECTED', 'CANCELLED', 'CANCELED', 'REFUNDED', 'SUBMITTING', 'AMBIGUOUS']) {
    const o = mkOrder({ status, price: 500 });
    const v = await postJson('/api/orders/success/verify', { order_ref: o.order_ref, currency: 'INR' });
    assert.equal(v.data.verified, false, status);
    assert.equal(v.data.conversion.eligible, false, status);
    const c = await postJson('/api/orders/success/claim', { order_ref: o.order_ref, currency: 'INR' });
    assert.equal(c.status, 409, status);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM purchase_conversions WHERE order_id=?').get(o.id).c, 0, status);
  }
});

await t('missing or mismatched wallet debit is never verified', async () => {
  const a = mkOrder({ price: 900, debit: 'none' });
  const b = mkOrder({ price: 900, debit: -800 });
  for (const o of [a, b]) {
    const v = await postJson('/api/orders/success/verify', { order_ref: o.order_ref, currency: 'INR' });
    assert.equal(v.data.verified, false);
    const c = await postJson('/api/orders/success/claim', { order_ref: o.order_ref, currency: 'INR' });
    assert.equal(c.status, 409);
  }
});

await t('another customer cannot see or claim the order', async () => {
  const o = mkOrder({ price: 700, status: 'COMPLETED' });
  const otherCk = cookieFor(other);
  const v = await postJson('/api/orders/success/verify', { order_ref: o.order_ref, currency: 'INR' }, otherCk);
  assert.equal(v.status, 404);
  const c = await postJson('/api/orders/success/claim', { order_ref: o.order_ref, currency: 'INR' }, otherCk);
  assert.equal(c.status, 404);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM purchase_conversions WHERE order_id=?').get(o.id).c, 0);
});

await t('invalid currency and unknown order are rejected safely', async () => {
  const o = mkOrder({ price: 500, status: 'COMPLETED' });
  const bad = await postJson('/api/orders/success/verify', { order_ref: o.order_ref, currency: 'BTC' });
  assert.equal(bad.status, 400);
  const missing = await postJson('/api/orders/success/verify', { order_ref: 'NOPE-404', currency: 'INR' });
  assert.equal(missing.status, 404);
});

await t('unauthenticated requests are refused', async () => {
  const r = await fetch(base + '/api/orders/success/verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order_ref: 'x', currency: 'INR' }),
  });
  assert.equal(r.status, 401);
});

await t('avatar is saved persistently and exposed on /me', async () => {
  const bad = await postJson('/api/auth/avatar', { avatar: 'alien-9' });
  assert.equal(bad.status, 400);
  const ok = await postJson('/api/auth/avatar', { avatar: 'girl-1' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.user.avatar, 'girl-1');
  const me = await fetch(base + '/api/auth/me', { headers: { Cookie: ck } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.avatar, 'girl-1');
  const ok2 = await postJson('/api/auth/avatar', { avatar: 'boy-4' });
  assert.equal(ok2.data.user.avatar, 'boy-4');
  assert.equal(db.prepare('SELECT avatar FROM users WHERE id=?').get(user.id).avatar, 'boy-4');
});

await t('all five avatars are accepted', async () => {
  for (const id of ['boy-1', 'boy-2', 'boy-3', 'boy-4', 'girl-1']) {
    const r = await postJson('/api/auth/avatar', { avatar: id });
    assert.equal(r.status, 200, id);
    assert.equal(r.data.user.avatar, id);
  }
});

server.close();
try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(`\npurchase success + avatar tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
