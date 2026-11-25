// In-place upgrade test: a database created with the PRE-Discord schema (RC3 schema.sql)
// that already holds an order is opened by the current db.js. The new column and tables
// must be added, and the existing rows must be unchanged. Uses a temp file only.
// Run: node --import ./scripts/support/register-dotenv-stub.mjs scripts/test-discord-migration-upgrade.mjs
// Needs the RC3 baseline checkout (env RC3_DIR, default ../../rc3/instasmm relative to this repo).
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RC3 = process.env.RC3_DIR || path.resolve(ROOT, '..', '..', 'rc3', 'instasmm');
const OLD_SCHEMA = path.join(RC3, 'server', 'schema.sql');
if (!existsSync(OLD_SCHEMA)) { console.log('BLOCKED  RC3 baseline schema not found at ' + OLD_SCHEMA); process.exit(3); }

const DIR = mkdtempSync(path.join(tmpdir(), 'discord-upgrade-'));
const FILE = path.join(DIR, 'upgrade.db');
process.env.DB_FILE = FILE;
process.env.ADMIN_EMAIL_1 = 'admin@example.test';
process.env.ADMIN_PASSWORD_1 = 'not-a-real-password-test-only';

// 1) Build the pre-Discord database with the RC3 schema and one real-looking order.
const old = new DatabaseSync(FILE);
old.exec(readFileSync(OLD_SCHEMA, 'utf8'));
old.exec("INSERT INTO users (email,password_hash,role,name,wallet_balance,created_at) VALUES ('buyer@example.test','x','client','Buyer',5000,0)");
old.exec("INSERT INTO categories (name,slug) VALUES ('C','c-upg')");
old.exec("INSERT INTO providers (name,adapter,currency,created_at,updated_at) VALUES ('P','smmpost','USD',0,0)");
old.exec("INSERT INTO services (category_id,provider_id,name,provider_rate,admin_rate,created_at) VALUES (1,1,'S',0,0,0)");
old.exec("INSERT INTO orders (order_ref,user_id,service_id,provider_id,link,quantity,price_inr,base_cost_inr,discount_inr,status,provider_charge,provider_currency,created_at,updated_at) VALUES ('UPG-1',1,1,1,'x',100,20000,0,0,'COMPLETED',0.5,'USD',1000,1000)");
const before = old.prepare("SELECT order_ref, price_inr, status, provider_charge FROM orders WHERE order_ref='UPG-1'").get();
const oldCols = old.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
assert.ok(!oldCols.includes('provider_fx_rate'), 'baseline really lacks the new column');
old.close();

let passed = 0, failed = 0;
const t = async (name, fn) => { try { await fn(); passed++; console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); } };

// 2) Open with the current code (runs schema + ensureColumns).
const { getDb } = await import(path.join(ROOT, 'server', 'db.js'));
const db = getDb();

await t('upgrade adds orders.provider_fx_rate', () => {
  assert.ok(db.prepare('PRAGMA table_info(orders)').all().some((c) => c.name === 'provider_fx_rate'));
});
await t('upgrade creates discord_outbox and order_financial_snapshots', () => {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  assert.ok(names.includes('discord_outbox')); assert.ok(names.includes('order_financial_snapshots'));
});
await t('existing order row is unchanged (status, price, charge, reference)', () => {
  const after = db.prepare("SELECT order_ref, price_inr, status, provider_charge FROM orders WHERE order_ref='UPG-1'").get();
  assert.deepEqual({ ...after }, { ...before });
});
await t('new column is NULL for existing orders (no backfill of a historical rate)', () => {
  assert.equal(db.prepare("SELECT provider_fx_rate r FROM orders WHERE order_ref='UPG-1'").get().r, null);
});
await t('re-opening the upgraded database keeps the column and the row', () => {
  db.close();
  const again = new DatabaseSync(FILE);
  assert.ok(again.prepare('PRAGMA table_info(orders)').all().some((c) => c.name === 'provider_fx_rate'));
  assert.equal(again.prepare("SELECT COUNT(*) c FROM orders WHERE order_ref='UPG-1'").get().c, 1);
  again.close();
});

console.log(`\n${passed} passed, ${failed} failed`);
rmSync(DIR, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
