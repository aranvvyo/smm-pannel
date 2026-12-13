// Phase-2 audit tests for the Discord logging core: refunds, historical FX, key change,
// rate limit across instances, 429 handling, pruning, and outbox delivery limits.
// node:sqlite + real schema.sql. No Discord network: fetch is mocked.
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import * as D from '../server/lib/discordLogs.js';
import { encryptSecret } from '../server/lib/secretBox.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(path.join(here, '..', 'server', 'schema.sql'), 'utf8');
const KEY_A = 'phase2-key-A-0123456789-abcdefghijklmnopq';
const KEY_B = 'phase2-key-B-9876543210-zyxwvutsrqponmlkj';
const ENV_A = { BACKUP_ENCRYPTION_KEY: KEY_A };
const ENV_B = { BACKUP_ENCRYPTION_KEY: KEY_B };
const TOKEN = 'FAKE.PHASE2.TOKEN-abcdefghijklmnopqrstuvwxyz0123';
const CH = '123456789012345678';
const DAY = 24 * 3600 * 1000;

let passed = 0; const failures = [];
async function t(name, fn) {
  try { await fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(e.message).split('\n').slice(0, 6).join(' | ')}`); }
}
const resp = (status, body = {}, headers = {}) => ({ ok: status >= 200 && status < 300, status, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, json: async () => body });
const mockFetch = (fn) => { const calls = []; const f = async (u, i) => { calls.push({ u, i }); return fn(u, i, calls.length); }; f.calls = calls; return f; };

function newDb(file = ':memory:') {
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  db.exec("INSERT OR IGNORE INTO settings (key,value) VALUES ('exchange_rate','100')");
  db.exec("INSERT OR IGNORE INTO users (id,email,password_hash,role,name,created_at) VALUES (2,'buyer@example.com','x','client','Buyer',0)");
  db.exec("INSERT OR IGNORE INTO categories (id,name,slug) VALUES (1,'C','c-phase2')");
  db.exec("INSERT OR IGNORE INTO providers (id,name,adapter,currency,created_at,updated_at) VALUES (1,'S','smmpost','USD',0,0),(2,'Demo','demo','USD',0,0)");
  db.exec("INSERT OR IGNORE INTO services (id,category_id,provider_id,name,provider_rate,admin_rate,created_at) VALUES (1,1,1,'Svc',0,0,0)");
  return db;
}
let n = 0;
function mkOrder(db, o = {}) {
  const price = o.price ?? 10000;
  const ref = `P2-${++n}`;
  const id = Number(db.prepare(`INSERT INTO orders (order_ref,user_id,service_id,provider_id,link,quantity,price_inr,base_cost_inr,discount_inr,status,remains,provider_charge,provider_currency,provider_fx_rate,created_at,updated_at)
    VALUES (?,2,1,?,'x',100,?,0,0,?,?,?,?,?,1000,1000)`).run(ref, o.provider ?? 1, price, o.status ?? 'COMPLETED', o.remains ?? 0,
    o.charge === undefined ? 0.5 : o.charge, o.currency === undefined ? 'USD' : o.currency, o.fx === undefined ? null : o.fx).lastInsertRowid);
  db.prepare("INSERT INTO transactions (user_id,type,amount_inr,balance_after,ref_id,created_at) VALUES (2,'order',?,0,?,1000)").run(-price, id);
  return { id, ref };
}
const refund = (db, id, amt) => db.prepare("INSERT INTO transactions (user_id,type,amount_inr,balance_after,ref_id,created_at) VALUES (2,'refund',?,0,?,2000)").run(amt, id);
const fin = (db, o, st) => D.calcFinancials(db, db.prepare('SELECT o.*, p.adapter AS provider_adapter, p.currency AS provider_default_currency FROM orders o JOIN providers p ON p.id=o.provider_id WHERE o.id=?').get(o.id), st);
const CH_ON = (db) => D.saveChannel(db, 'profit', { channel_id: CH, enabled: true }, ENV_A);

console.log('== Refund accounting (full, partial, repeated)');
await t('full refund: realized 0, profit is negative cost, margin null', () => {
  const db = newDb(); const o = mkOrder(db, { price: 10000, charge: 0.5 });
  refund(db, o.id, 10000);
  const f = fin(db, o, 'CANCELED');
  assert.equal(f.realized_inr, 0); assert.equal(f.cost_inr, 5000); assert.equal(f.profit_inr, -5000); assert.equal(f.margin_pct, null);
});
await t('partial refund: realized = charged − refunded; profit from realized revenue', () => {
  const db = newDb(); const o = mkOrder(db, { price: 10000, charge: 0.5 });
  refund(db, o.id, 4000);
  const f = fin(db, o, 'CANCELED');
  assert.equal(f.realized_inr, 6000); assert.equal(f.profit_inr, 1000); assert.equal(f.refund_exceeds_revenue, false);
});
await t('repeated refund rows (defect scenario): over-refund is flagged, not hidden', () => {
  const db = newDb(); const o = mkOrder(db, { price: 10000, charge: 0.5 });
  refund(db, o.id, 10000); refund(db, o.id, 10000);
  const f = fin(db, o, 'CANCELED');
  assert.equal(f.refund_exceeds_revenue, true);
  assert.equal(f.realized_inr, -10000);
  assert.equal(f.margin_pct, null);
});
await t('over-refund shows a warning on the closure embed', () => {
  const db = newDb(); CH_ON(db); const o = mkOrder(db, { price: 10000, charge: 0.5 });
  refund(db, o.id, 10000); refund(db, o.id, 10000);
  D.recordOrderClosed(db, o.id, 'CANCELED', 5000);
  const e = JSON.parse(db.prepare("SELECT payload_json p FROM discord_outbox WHERE kind='profit'").get().p);
  assert.ok(e.fields.some((f) => f.value.includes('Refunds exceed')));
});

console.log('== Historical exchange rate');
await t('stored rate is used even after the admin changes the current rate', () => {
  const db = newDb(); const o = mkOrder(db, { price: 10000, charge: 0.5, fx: 80 });
  db.prepare("UPDATE settings SET value='120' WHERE key='exchange_rate'").run();
  const f = fin(db, o, 'COMPLETED');
  assert.equal(f.fx_source, 'stored_at_charge'); assert.equal(f.cost_inr, 4000); // 0.5 USD × 100 × 80
});
await t('no stored rate: closure rate used and labelled as fallback', () => {
  const db = newDb(); const o = mkOrder(db, { price: 10000, charge: 0.5, fx: null });
  const f = fin(db, o, 'COMPLETED');
  assert.equal(f.fx_source, 'closure_rate_fallback'); assert.equal(f.cost_inr, 5000);
});
await t('fallback warning appears on the profit embed', () => {
  const db = newDb(); CH_ON(db); const o = mkOrder(db, { price: 10000, charge: 0.5, fx: null });
  D.recordOrderClosed(db, o.id, 'COMPLETED', 5000);
  const e = JSON.parse(db.prepare("SELECT payload_json p FROM discord_outbox WHERE kind='profit'").get().p);
  assert.ok(e.fields.some((f) => f.name === 'FX warning'));
});
await t('INR-billed supplier never uses or needs an exchange rate', () => {
  const db = newDb(); const o = mkOrder(db, { price: 10000, charge: 30, currency: 'INR', fx: null });
  const f = fin(db, o, 'COMPLETED');
  assert.equal(f.cost_inr, 3000); assert.equal(f.fx_source, null);
});
await t('snapshot persists fx_source', () => {
  const db = newDb(); const o = mkOrder(db, { price: 10000, charge: 0.5, fx: 90 });
  D.recordOrderClosed(db, o.id, 'COMPLETED', 5000);
  assert.equal(db.prepare('SELECT fx_source FROM order_financial_snapshots WHERE order_id=?').get(o.id).fx_source, 'stored_at_charge');
});

console.log('== Encryption key change and token handling');
await t('older encrypted token + different key: reported unusable, nothing overwritten, not sent', async () => {
  const db = newDb();
  db.prepare("INSERT INTO settings (key,value) VALUES ('discord_logs_token_enc', ?)").run(encryptSecret(TOKEN, ENV_A));
  assert.equal(D.readConfig(db, ENV_A).bot.token_usable, true);
  const before = db.prepare("SELECT value FROM settings WHERE key='discord_logs_token_enc'").get().value;
  const cfg = D.readConfig(db, ENV_B);
  assert.equal(cfg.bot.token_saved, true); assert.equal(cfg.bot.token_usable, false);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='discord_logs_token_enc'").get().value, before, 'stored value untouched');
  const f = mockFetch(() => resp(200, { id: '1' }));
  const s = await D.deliverDueEvents(db, { env: ENV_B, now: () => 1, fetchImpl: f });
  assert.equal(f.calls.length, 0); assert.equal(s.delivered, 0);
});
await t('after an older encrypted token stops reading: pasting the token again restores service', () => {
  const db = newDb();
  db.prepare("INSERT INTO settings (key,value) VALUES ('discord_logs_token_enc', ?)").run(encryptSecret(TOKEN, ENV_A));
  D.saveBotToken(db, TOKEN, ENV_B);
  assert.equal(D.readConfig(db, ENV_B).bot.token_usable, true);
});
await t('token_usable output never contains the token or ciphertext', () => {
  const db = newDb(); D.saveBotToken(db, TOKEN, ENV_A);
  const s = JSON.stringify(D.readConfig(db, ENV_B));
  assert.ok(!s.includes(TOKEN)); assert.ok(!s.includes('enc:v1:'));
});
await t('Discord token and backup token coexist; each decrypts to its own value only', () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV_A);
  const backupTok = 'BACKUP.FIXTURE.TOKEN-0000000000000000000000000000';
  db.prepare("INSERT INTO settings (key,value) VALUES ('backup_token_enc', ?)").run(encryptSecret(backupTok, ENV_A));
  const cfg = JSON.stringify(D.readConfig(db, ENV_A));
  assert.ok(!cfg.includes('backup_token_enc')); assert.ok(!cfg.includes(backupTok));
  assert.ok(D.readConfig(db, ENV_A).bot.token_usable);
});

await t('bot test success result never contains the token', async () => {
  const db = newDb(); D.saveBotToken(db, TOKEN, ENV_A);
  const out = await D.testBot(db, ENV_A, { fetchImpl: mockFetch(() => resp(200, { id: '42', username: 'InstaBot' })) });
  assert.equal(out.ok, true);
  assert.ok(!JSON.stringify(out).includes(TOKEN));
  assert.ok(!JSON.stringify(D.readConfig(db, ENV_A)).includes(TOKEN));
});

console.log('== Delivery: rate limits and batch size');
await t('Discord 429 stops the tick; remaining rows are not attempted', async () => {
  const db = newDb(); D.saveBotToken(db, TOKEN, ENV_A); D.saveChannel(db, 'order', { channel_id: CH, enabled: true }, ENV_A);
  const o = []; for (let i = 0; i < 4; i++) o.push(mkOrder(db, { status: 'PENDING' }));
  for (const x of o) D.enqueueOrderCreated(db, x.id, 1000);
  const f = mockFetch(() => resp(429, {}, { 'retry-after': '5' }));
  const s = await D.deliverDueEvents(db, { env: ENV_A, now: () => 1000, fetchImpl: f });
  assert.equal(f.calls.length, 1, 'one attempt only');
  assert.equal(s.retried, 1);
  const pending = db.prepare("SELECT COUNT(*) c FROM discord_outbox WHERE status='pending' AND attempts=0").get().c;
  assert.equal(pending, 3, 'the other three were not claimed');
});
await t('default batch is 10 per tick (decision recorded in the audit report)', async () => {
  const db = newDb(); D.saveBotToken(db, TOKEN, ENV_A); D.saveChannel(db, 'order', { channel_id: CH, enabled: true }, ENV_A);
  for (let i = 0; i < 12; i++) { const o = mkOrder(db, { status: 'PENDING' }); D.enqueueOrderCreated(db, o.id, 1000); }
  const f = mockFetch(() => resp(200, { id: '1' }));
  const s = await D.deliverDueEvents(db, { env: ENV_A, now: () => 1000, fetchImpl: f });
  assert.equal(s.delivered, 10);
});

console.log('== Rate limit shared across instances');
await t('admin test action limited across two application instances sharing one database file', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'phase2-rl-'));
  try {
    const file = path.join(dir, 'shared.db');
    const a = newDb(file); const b = new DatabaseSync(file);
    assert.equal(D.claimActionDb(a, 'send:order:1', 30000, 100000), true, 'instance A first');
    assert.equal(D.claimActionDb(b, 'send:order:1', 30000, 110000), false, 'instance B inside the window');
    assert.equal(D.claimActionDb(b, 'send:order:1', 30000, 131000), true, 'after the window');
    assert.equal(D.claimActionDb(a, 'send:order:2', 30000, 110000), true, 'other action not blocked');
    b.close(); a.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

console.log('== Outbox retention and at-least-once limit');
await t('failed and skipped rows older than 90 days are pruned; recent kept', () => {
  const db = newDb();
  const ins = (status, at) => db.prepare("INSERT INTO discord_outbox (idem_key,kind,event,payload_json,status,next_attempt_at,created_at,updated_at) VALUES (?,'order','e','{}',?,0,0,?)").run(`k-${status}-${at}`, status, at);
  const now = 200 * DAY;
  ins('failed', now - 100 * DAY); ins('skipped', now - 100 * DAY); ins('failed', now - 10 * DAY); ins('delivered', now - 100 * DAY);
  assert.equal(D.pruneClosedFailures(db, now), 2);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM discord_outbox WHERE status='failed'").get().c, 1);
});
await t('KNOWN LIMIT (documented): a worker that crashes after Discord accepts a message causes one resend after lease expiry', async () => {
  const db = newDb(); D.saveBotToken(db, TOKEN, ENV_A); D.saveChannel(db, 'order', { channel_id: CH, enabled: true }, ENV_A);
  const o = mkOrder(db, { status: 'PENDING' }); D.enqueueOrderCreated(db, o.id, 1000);
  // Worker A sends, then crashes before writing "delivered". Simulated: row left "sending" with an expired lease.
  const sentByA = mockFetch(() => resp(200, { id: 'a' })); await sentByA(); // Discord accepted it
  db.prepare("UPDATE discord_outbox SET status='sending', lease_until=0, lease_owner='A'").run();
  const f = mockFetch(() => resp(200, { id: 'b' }));
  await D.deliverDueEvents(db, { env: ENV_A, now: () => 10 * 60 * 1000, fetchImpl: f, instanceId: 'B' });
  assert.equal(f.calls.length, 1, 'resend happens: Discord has no dedupe key for bot messages');
});
await t('lease (60 s) is longer than the send timeout (15 s), so a slow send is not re-claimed', () => {
  const db = newDb(); D.saveBotToken(db, TOKEN, ENV_A); D.saveChannel(db, 'order', { channel_id: CH, enabled: true }, ENV_A);
  const o = mkOrder(db, { status: 'PENDING' }); D.enqueueOrderCreated(db, o.id, 1000);
  let sawSending = null;
  const slow = async () => { sawSending = db.prepare('SELECT lease_until FROM discord_outbox').get().lease_until; return resp(200, { id: 's' }); };
  return D.deliverDueEvents(db, { env: ENV_A, now: () => 1000, fetchImpl: slow, leaseMs: 60000 }).then(() => {
    assert.ok(sawSending - 1000 >= 15000, 'lease covers the 15 s timeout');
  });
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { console.log('FAILED:', failures.join(' | ')); process.exit(1); }
