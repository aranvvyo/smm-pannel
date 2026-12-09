// INR "I Have Paid" alert: one Discord outbox row per deposit, the Paynote (order id)
// is in the alert, the email is masked, and nothing is queued when the channel is off.
// Run: node --import ./scripts/support/register-dotenv-stub.mjs scripts/test-inr-claim-alert.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = mkdtempSync(path.join(tmpdir(), 'inr-claim-alert-'));
process.env.DB_FILE = path.join(TEST_DIR, 'claim.db');
process.env.ADMIN_EMAIL_1 = 'admin@example.test';
process.env.ADMIN_PASSWORD_1 = 'not-a-real-password-test-only';

const { getDb } = await import(path.join(ROOT, 'server', 'db.js'));
const { config } = await import(path.join(ROOT, 'server', 'config.js'));
const D = await import(path.join(ROOT, 'server', 'lib', 'discordLogs.js'));

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); }
};

const db = getDb();
db.prepare("INSERT INTO users (email,password_hash,role,name,created_at) VALUES ('payer.name@example.test','x','client','Payer',0)").run();
const userId = db.prepare("SELECT id FROM users WHERE email='payer.name@example.test'").get().id;

function makeDeposit(orderId) {
  db.prepare(`INSERT INTO inr_deposits (user_id, credit_paise, surcharge_paise, total_paise, status, created_at, order_id)
              VALUES (?,?,?,?,'awaiting_verification',?,?)`).run(userId, 10000, 1000, 11000, Date.now(), orderId);
  return Number(db.prepare('SELECT id FROM inr_deposits WHERE order_id=?').get(orderId).id);
}

const orderId = 'INR202612041200ABCD';
const depositId = makeDeposit(orderId);

console.log('\nINR claim alert');
t('the UPI default is the new receiving ID', () => {
  assert.equal(config.vcGetaway.upiId, 'mahaloot.store.singh@fam');
});
t('the INR channel is seeded to the owner channel and enabled', () => {
  assert.equal(config.defaultSettings.discord_logs_inr_channel_id, '1578146416071548989');
  assert.equal(config.defaultSettings.discord_logs_inr_enabled, '1');
  const row = db.prepare("SELECT value FROM settings WHERE key='discord_logs_inr_channel_id'").get();
  assert.equal(row.value, '1578146416071548989');
});
t('a claim queues one alert with the Paynote and a masked email', () => {
  const out = D.enqueueInrClaim(db, { depositId, upiId: config.vcGetaway.upiId, now: 1000 });
  assert.equal(out.queued, true);
  const row = db.prepare("SELECT kind, payload_json FROM discord_outbox WHERE idem_key=?").get(`inr_claim:${depositId}`);
  assert.equal(row.kind, 'inr');
  assert.ok(row.payload_json.includes(orderId), 'Paynote missing');
  assert.ok(!row.payload_json.includes('payer.name@example.test'), 'full email leaked');
  assert.ok(row.payload_json.includes('Wallet credit'));
  assert.ok(row.payload_json.includes('mahaloot.store.singh@fam'), 'UPI ID missing');
  assert.ok(row.payload_json.includes('Invoice'), 'Invoice field missing');
});
t('a repeated claim for the same deposit does not add a second alert', () => {
  const again = D.enqueueInrClaim(db, { depositId, now: 2000 });
  assert.equal(again.queued, false);
  const n = db.prepare("SELECT COUNT(*) c FROM discord_outbox WHERE idem_key=?").get(`inr_claim:${depositId}`).c;
  assert.equal(n, 1);
});
t('with the INR channel switched off nothing is queued', () => {
  db.prepare("UPDATE settings SET value='0' WHERE key='discord_logs_inr_enabled'").run();
  const other = makeDeposit('INR202612041201EFGH');
  const out = D.enqueueInrClaim(db, { depositId: other, now: 3000 });
  assert.equal(out.queued, false);
  assert.equal(out.reason, 'disabled');
  db.prepare("UPDATE settings SET value='1' WHERE key='discord_logs_inr_enabled'").run();
});
t('an unknown deposit queues nothing', () => {
  assert.equal(D.enqueueInrClaim(db, { depositId: 999999, now: 4000 }).reason, 'no_deposit');
});

console.log(`\nINR claim alert: ${passed} passed, ${failed} failed`);
rmSync(TEST_DIR, { recursive: true, force: true });
if (failed) process.exitCode = 1;
