// Admin-editable receiving UPI ID. Real database, temp file.
// Run: node --import ./scripts/support/register-dotenv-stub.mjs scripts/test-inr-upi-setting.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.DB_FILE = path.join(mkdtempSync(path.join(tmpdir(), 'upi-')), 'upi.db');
process.env.ADMIN_EMAIL_1 = 'admin@example.test';
process.env.ADMIN_PASSWORD_1 = 'not-a-real-password-test-only';
delete process.env.VCGETAWAY_UPI_ID;

const { getDb, setSetting } = await import(path.join(ROOT, 'server/db.js'));
const { receivingUpiId, UPI_SETTING_KEY } = await import(path.join(ROOT, 'server/lib/receivingUpi.js'));
const { createInrDeposit, toClientView } = await import(path.join(ROOT, 'server/lib/inrDeposits.js'));
const { config } = await import(path.join(ROOT, 'server/config.js'));

let passed = 0, failed = 0;
const t = async (name, fn) => { try { await fn(); passed++; console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); } };

const db = getDb();
const user = Number(db.prepare("SELECT id FROM users WHERE role='client' LIMIT 1").get().id);
const row = (id) => db.prepare('SELECT * FROM inr_deposits WHERE id=?').get(id);
const pa = (uri) => new URL(uri).searchParams.get('pa');

await t('with no setting the server default is used', () => {
  assert.equal(receivingUpiId(), config.vcGetaway.upiId);
});
let first;
await t('an invoice records the UPI ID in force when it was created', () => {
  const out = createInrDeposit({ userId: user, rupees: 500 });
  assert.ok(out.ok, JSON.stringify(out));
  first = out.deposit.id;
  assert.equal(row(first).upi_id, config.vcGetaway.upiId);
  assert.equal(pa(toClientView(row(first)).upi_uri), config.vcGetaway.upiId);
});
await t('after the admin changes the UPI ID, new invoices use it', () => {
  setSetting(UPI_SETTING_KEY, 'new.shop@okbank');
  assert.equal(receivingUpiId(), 'new.shop@okbank');
  const out = createInrDeposit({ userId: user, rupees: 600 });
  assert.equal(pa(toClientView(row(out.deposit.id)).upi_uri), 'new.shop@okbank');
});
await t('an invoice already issued keeps its original UPI ID', () => {
  assert.equal(pa(toClientView(row(first)).upi_uri), config.vcGetaway.upiId);
});
await t('an invalid stored value falls back to the default, never to a broken payee', () => {
  setSetting(UPI_SETTING_KEY, 'not a upi id');
  assert.equal(receivingUpiId(), config.vcGetaway.upiId);
});
await t('blank resets to the default', () => {
  setSetting(UPI_SETTING_KEY, '');
  assert.equal(receivingUpiId(), config.vcGetaway.upiId);
});
await t('the settings route validates and logs the change', () => {
  const src = readFileSync(path.join(ROOT, 'server/routes/admin.settings.js'), 'utf8');
  assert.ok(/UPI_SETTING_KEY\) \{[\s\S]{0,400}isValidUpiId\(v\)/.test(src));
  assert.ok(src.includes("'inr_upi_id_changed'"));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
