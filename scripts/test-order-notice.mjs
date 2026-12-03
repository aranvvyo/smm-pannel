// Order popup notice and the temporary Instagram follower refill block.
// Real database (temp file). The block must refuse BEFORE any debit or supplier call.
// Run: node --import ./scripts/support/register-dotenv-stub.mjs scripts/test-order-notice.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = mkdtempSync(path.join(tmpdir(), 'order-notice-'));
process.env.DB_FILE = path.join(DIR, 'notice.db');
process.env.ADMIN_EMAIL_1 = 'admin@example.test';
process.env.ADMIN_PASSWORD_1 = 'not-a-real-password-test-only';

const { getDb, setSetting } = await import(path.join(ROOT, 'server', 'db.js'));
const N = await import(path.join(ROOT, 'server', 'lib', 'orderNotice.js'));
const { placeOrder } = await import(path.join(ROOT, 'server', 'lib', 'orderRouter.js'));
const { registerProviderAdapter } = await import(path.join(ROOT, 'server', 'lib', 'provider.js'));

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); }
};
const ta = async (name, fn) => {
  try { await fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); }
};

// A supplier stub that must never be reached for a blocked order.
let supplierCalls = 0;
registerProviderAdapter('noticefake', () => ({
  kind: 'mock',
  async placeOrder() { supplierCalls++; return { id: 'S1' }; },
  async cancel() { return {}; },
}));

console.log('\nrules');
t('Instagram follower services with refill are matched', () => {
  assert.equal(N.isInstagramFollowerRefill({ name: 'Instagram Followers [Refill 30 days]', refill: 1 }), true);
  assert.equal(N.isInstagramFollowerRefill({ name: 'instagram followers', refill: '1' }), true);
});
t('other services are not matched', () => {
  assert.equal(N.isInstagramFollowerRefill({ name: 'Instagram Followers', refill: 0 }), false);
  assert.equal(N.isInstagramFollowerRefill({ name: 'Instagram Likes', refill: 1 }), false);
  assert.equal(N.isInstagramFollowerRefill({ name: 'YouTube Followers', refill: 1 }), false);
  assert.equal(N.isInstagramFollowerRefill(null), false);
});
t('validation: on/off only for the switches', () => {
  assert.equal(N.validateNoticeSetting('order_notice_enabled', '1').ok, true);
  assert.equal(N.validateNoticeSetting('order_notice_enabled', 'yes').ok, false);
  assert.equal(N.validateNoticeSetting('ig_refill_block_enabled', '0').ok, true);
});
t('validation: titles and messages have length limits; the refill message cannot be blank', () => {
  assert.equal(N.validateNoticeSetting('order_notice_title', 'x'.repeat(81)).ok, false);
  assert.equal(N.validateNoticeSetting('order_notice_message', 'x'.repeat(501)).ok, false);
  assert.equal(N.validateNoticeSetting('order_notice_message', '').ok, true);
  assert.equal(N.validateNoticeSetting('ig_refill_block_message', '   ').ok, false);
});
t('validation: unknown keys are refused', () => {
  assert.equal(N.validateNoticeSetting('admin_password', 'x').ok, false);
});

const db = getDb();
console.log('\nsettings and block (database)');
t('defaults are seeded for a new install', () => {
  const s = N.noticeSettings(db);
  assert.equal(s.order_notice.enabled, true);
  assert.equal(s.refill_block.enabled, true);
  assert.ok(s.refill_block.message.includes('Instagram Followers'));
});
t('the admin message change is what the customer sees', () => {
  setSetting('ig_refill_block_message', 'Back on Monday. Thank you.');
  assert.equal(N.noticeSettings(db).refill_block.message, 'Back on Monday. Thank you.');
  setSetting('ig_refill_block_message', N.DEFAULT_REFILL_BLOCK.message);
});

// Fixtures for a real order attempt.
db.prepare("INSERT INTO users (email,password_hash,role,name,created_at,wallet_balance) VALUES ('buyer@example.test','x','client','Buyer',0,1000000)").run();
const buyer = db.prepare("SELECT id, email, role, wallet_balance FROM users WHERE email='buyer@example.test'").get();
db.prepare("INSERT INTO categories (name,slug) VALUES ('IG','cat-ig-notice')").run();
const cat = Number(db.prepare("SELECT id FROM categories WHERE slug='cat-ig-notice'").get().id);
db.prepare("INSERT INTO providers (name,adapter,currency,active,created_at,updated_at) VALUES ('NoticeProv','noticefake','INR',1,0,0)").run();
const prov = Number(db.prepare("SELECT id FROM providers WHERE name='NoticeProv'").get().id);
const NOW = Date.now();
const insertSvc = (name, refill) => {
  db.prepare(`INSERT INTO services (category_id,provider_id,provider_service_id,name,provider_rate,admin_rate,cost_inr,cost_checked_at,min,max,refill,cancel,status,created_at)
              VALUES (?,?,?,?,10,20,10,?,10,1000,?,0,1,0)`).run(cat, prov, `P${name.length}${refill}`, name, NOW, refill);
  return Number(db.prepare('SELECT id FROM services WHERE name=?').get(name).id);
};
const igRefill = insertSvc('Instagram Followers [Refill 30 days]', 1);
const igNoRefill = insertSvc('Instagram Followers [No refill]', 0);
const balanceBefore = Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(buyer.id).wallet_balance);
const txBefore = Number(db.prepare('SELECT COUNT(*) c FROM transactions WHERE user_id=?').get(buyer.id).c);

await ta('a blocked refill service is refused with the admin message, before any debit', async () => {
  let err = null;
  try { await placeOrder({ user: buyer, serviceId: igRefill, link: 'https://instagram.com/x', quantity: 100 }); }
  catch (e) { err = e; }
  assert.ok(err, 'expected a refusal');
  assert.equal(err.code, N.SERVICE_TEMPORARILY_UNAVAILABLE);
  assert.ok(err.message.includes('temporarily unavailable'));
  assert.equal(supplierCalls, 0, 'the supplier was called');
  assert.equal(Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(buyer.id).wallet_balance), balanceBefore);
  assert.equal(Number(db.prepare('SELECT COUNT(*) c FROM transactions WHERE user_id=?').get(buyer.id).c), txBefore);
});
await ta('the block can be switched off by the admin', async () => {
  setSetting('ig_refill_block_enabled', '0');
  assert.equal(N.temporaryBlockFor(db, { name: 'Instagram Followers [Refill]', refill: 1 }), null);
  setSetting('ig_refill_block_enabled', '1');
});
await ta('a non-refill Instagram follower service is not blocked by this rule', async () => {
  let code = null;
  try { await placeOrder({ user: buyer, serviceId: igNoRefill, link: 'https://instagram.com/x', quantity: 100 }); }
  catch (e) { code = e.code || null; }
  assert.notEqual(code, N.SERVICE_TEMPORARILY_UNAVAILABLE);
});

console.log(`\norder notice tests: ${passed} passed, ${failed} failed`);
rmSync(DIR, { recursive: true, force: true });
if (failed) process.exitCode = 1;
