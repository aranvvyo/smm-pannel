// Discord logging core tests. Uses node:sqlite with the real schema.sql (in memory).
// No Discord network calls: fetch is replaced with a mock.
// Run: node scripts/test-discord-logs.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as D from '../server/lib/discordLogs.js';
import { isHiddenSettingKey } from '../server/lib/settingsVisibility.js';
import { encryptSecret } from '../server/lib/secretBox.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(path.join(here, '..', 'server', 'schema.sql'), 'utf8');
const ENV = { BACKUP_ENCRYPTION_KEY: 'test-only-key-0123456789-abcdefghijklmnop' };
const TOKEN = 'FAKE.TEST.TOKEN-abcdefghijklmnopqrstuvwxyz0123456789';
const CH_ORDER = '123456789012345678';
const CH_AUTH = '223456789012345678';
const CH_PROFIT = '323456789012345678';

let passed = 0; const failures = [];
async function t(name, fn) {
  try { await fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(e.message).split("\n").slice(0,8).join(" | ")}`); }
}

function newDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.exec("INSERT INTO settings (key,value) VALUES ('exchange_rate','100')"); // production seeds this default
  db.exec(`INSERT INTO users (id,email,password_hash,role,name,created_at) VALUES (1,'admin@example.com','x','admin','Admin',0),(2,'alice@example.com','x','client','Alice Example',0)`);
  db.exec(`INSERT INTO providers (id,name,adapter,currency,created_at,updated_at) VALUES (1,'Supplier A','smmpost','USD',0,0),(2,'Demo','demo','USD',0,0)`);
  db.exec(`INSERT INTO categories (id,name,slug) VALUES (1,'Followers','followers')`);
  db.exec(`INSERT INTO services (id,category_id,provider_id,name,provider_rate,admin_rate,created_at) VALUES (1,1,1,'Instagram Followers',0,0,0)`);
  return db;
}
let refN = 0;
function mkOrder(db, o = {}) {
  const ref = `ORD${++refN}`;
  const price = o.price ?? 10000;
  const r = db.prepare(`INSERT INTO orders (order_ref,user_id,service_id,provider_id,link,quantity,price_inr,base_cost_inr,discount_inr,status,provider_charge,provider_currency,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ref, o.user ?? 2, o.service ?? 1, o.provider ?? 1, 'https://example.com/p', o.qty ?? 100,
      price, 0, 0, o.status ?? 'PENDING', o.charge === undefined ? 0.5 : o.charge, o.currency === undefined ? 'USD' : o.currency, 1000, 1000);
  const id = Number(r.lastInsertRowid);
  db.prepare(`INSERT INTO transactions (user_id,type,amount_inr,balance_after,ref_id,created_at) VALUES (?,'order',?,0,?,1000)`)
    .run(o.user ?? 2, o.debit ?? -price, id);
  return { id, ref };
}
function refund(db, orderId, amount) {
  db.prepare(`INSERT INTO transactions (user_id,type,amount_inr,balance_after,ref_id,created_at) VALUES (2,'refund',?,0,?,2000)`).run(amount, orderId);
}
function enableAll(db) {
  for (const [k, ch] of [['order', CH_ORDER], ['auth', CH_AUTH], ['profit', CH_PROFIT]]) D.saveChannel(db, k, { channel_id: ch, enabled: true }, ENV);
}
function outbox(db, kind) { return db.prepare('SELECT * FROM discord_outbox WHERE kind=? ORDER BY id').all(kind); }
const mockFetch = (handler) => { const calls = []; const f = async (url, init) => { calls.push({ url, init }); return handler(url, init, calls.length); }; f.calls = calls; return f; };
const resp = (status, body = {}, headers = {}) => ({ ok: status >= 200 && status < 300, status, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, json: async () => body, text: async () => JSON.stringify(body) });

console.log('== Settings visibility');
await t('backup_* and discord_logs_* keys hidden from generic settings API', () => {
  assert.equal(isHiddenSettingKey('backup_token_enc'), true);
  assert.equal(isHiddenSettingKey('backup_channel_id'), true);
  assert.equal(isHiddenSettingKey('discord_logs_token_enc'), true);
  assert.equal(isHiddenSettingKey('apirone_transfer_key'), true);
  assert.equal(isHiddenSettingKey('exchange_rate'), false);
  assert.equal(isHiddenSettingKey('support_email'), false);
});

console.log('== Bot token');
await t('token is encrypted at rest (AES-256-GCM); plain value is never stored', () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  const stored = db.prepare("SELECT value FROM settings WHERE key='discord_logs_token_enc'").get().value;
  assert.ok(stored.startsWith('enc:v1:'));
  assert.ok(!stored.includes(TOKEN));
  const cfg = D.readConfig(db, ENV);
  assert.equal(cfg.bot.token_saved, true); assert.equal(cfg.bot.token_usable, true);
  assert.ok(!JSON.stringify(cfg).includes('enc:v1:'));
});
await t('saving a token without the server encryption key is refused (503), nothing stored', () => {
  const db = newDb();
  assert.throws(() => D.saveBotToken(db, TOKEN, {}), (e) => e.status === 503);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM settings WHERE key='discord_logs_token_enc'").get().c, 0);
});
await t('a legacy plain-text token still reads and is encrypted in place at boot', () => {
  const db = newDb();
  db.prepare("INSERT INTO settings (key,value) VALUES ('discord_logs_token_enc', ?)").run(TOKEN);
  assert.equal(D.readConfig(db, ENV).bot.token_usable, true);
  assert.equal(D.encryptStoredTokenIfPlain(db, ENV), true);
  const stored = db.prepare("SELECT value FROM settings WHERE key='discord_logs_token_enc'").get().value;
  assert.ok(stored.startsWith('enc:v1:')); assert.ok(!stored.includes(TOKEN));
  assert.equal(D.readConfig(db, ENV).bot.token_usable, true);
  assert.equal(D.encryptStoredTokenIfPlain(db, ENV), false, 'second run is a no-op');
});
await t('an older encrypted token still reads when the key is present', () => {
  const db = newDb();
  db.prepare("INSERT INTO settings (key,value) VALUES ('discord_logs_token_enc', ?)").run(encryptSecret(TOKEN, ENV));
  assert.equal(D.readConfig(db, ENV).bot.token_usable, true);
  assert.equal(D.readConfig(db, {}).bot.token_usable, false);
});
await t('readConfig never contains the token or ciphertext', () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  const cfg = JSON.stringify(D.readConfig(db, ENV));
  assert.ok(!cfg.includes(TOKEN));
  assert.ok(!cfg.includes('enc:v1:'));
  assert.equal(D.readConfig(db, ENV).bot.token_saved, true);
});
await t('malformed token rejected (400) and not stored', () => {
  const db = newDb();
  assert.throws(() => D.saveBotToken(db, 'short', ENV), (e) => e.status === 400);
  assert.throws(() => D.saveBotToken(db, 'has spaces in the token value 12345678901234567890', ENV), (e) => e.status === 400);
});
await t('updating the token replaces the stored value and resets bot status', () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  const first = db.prepare("SELECT value FROM settings WHERE key='discord_logs_token_enc'").get().value;
  D.saveBotToken(db, TOKEN + 'X', ENV);
  const second = db.prepare("SELECT value FROM settings WHERE key='discord_logs_token_enc'").get().value;
  assert.notEqual(first, second);
  assert.equal(D.readConfig(db, ENV).bot.status, 'not_tested');
});
await t('Test Bot Connection: success stores username and marks connected', async () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  const f = mockFetch(() => resp(200, { id: '42', username: 'InstaBot' }));
  const out = await D.testBot(db, ENV, { fetchImpl: f });
  assert.equal(out.ok, true);
  assert.equal(out.username, 'InstaBot');
  assert.equal(D.readConfig(db, ENV).bot.status, 'connected');
  assert.equal(f.calls[0].init.headers.Authorization, `Bot ${TOKEN}`);
});
await t('Test Bot Connection: invalid token (401) → invalid_token, token not in result or config', async () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  const f = mockFetch(() => resp(401, { message: `401: Unauthorized ${TOKEN}` }));
  const out = await D.testBot(db, ENV, { fetchImpl: f });
  assert.equal(out.status, 'invalid_token');
  assert.ok(!JSON.stringify(out).includes(TOKEN));
  assert.ok(!JSON.stringify(D.readConfig(db, ENV)).includes(TOKEN));
});
await t('Test Bot Connection: network failure → unreachable (no crash)', async () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  const out = await D.testBot(db, ENV, { fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.equal(out.status, 'unreachable');
});
await t('disconnect requires the DISCONNECT path and clears token, username and pending events', () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: true }, ENV);
  mkOrder(db, { status: 'PENDING' });
  D.enqueueOrderCreated(db, 1, 5000);
  const out = D.disconnectBot(db, 6000);
  assert.equal(out.skipped, 1);
  assert.equal(D.readConfig(db, ENV).bot.token_saved, false);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM settings WHERE key='discord_logs_token_enc'").get().c, 0);
  assert.equal(db.prepare("SELECT status FROM discord_outbox").get().status, 'skipped');
});

console.log('== Channels');
await t('channel ID validation: letters, short, long rejected; 17–20 digits accepted', () => {
  const db = newDb();
  for (const bad of ['abc', '1234567890123456', '123456789012345678901', '12345678901234567a']) {
    assert.throws(() => D.saveChannel(db, 'order', { channel_id: bad, enabled: false }, ENV), (e) => e.status === 400, bad);
  }
  D.saveChannel(db, 'order', { channel_id: '12345678901234567', enabled: false }, ENV);
  D.saveChannel(db, 'order', { channel_id: '12345678901234567890', enabled: false }, ENV);
});
await t('cannot enable a channel without an ID', () => {
  const db = newDb();
  assert.throws(() => D.saveChannel(db, 'auth', { channel_id: '', enabled: true }, ENV), (e) => e.status === 400);
});
await t('unknown channel kind rejected (404)', () => {
  const db = newDb();
  assert.throws(() => D.saveChannel(db, 'nope', { channel_id: CH_ORDER }, ENV), (e) => e.status === 404);
});
await t('channels configured independently (each has its own enable flag and ID)', () => {
  const db = newDb();
  D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: true }, ENV);
  D.saveChannel(db, 'profit', { channel_id: CH_PROFIT, enabled: false }, ENV);
  const c = D.readConfig(db, ENV).channels;
  assert.equal(c.order.enabled, true); assert.equal(c.order.channel_id, CH_ORDER);
  assert.equal(c.profit.enabled, false); assert.equal(c.profit.channel_id, CH_PROFIT);
  assert.equal(c.auth.enabled, false);
});
await t('Send Test Log: POST to channel, ok status, token not echoed', async () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: true }, ENV);
  const f = mockFetch(() => resp(200, { id: '77' }));
  const out = await D.sendTestLog(db, 'order', ENV, { fetchImpl: f });
  assert.equal(out.status, 'ok');
  assert.ok(f.calls[0].url.endsWith(`/channels/${CH_ORDER}/messages`));
  assert.equal(f.calls[0].init.method, 'POST');
  assert.ok(!JSON.stringify(out).includes(TOKEN));
});
await t('Send Test Log: 403 → no_send_permission, error text has no token', async () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: true }, ENV);
  const out = await D.sendTestLog(db, 'order', ENV, { fetchImpl: mockFetch(() => resp(403, { message: TOKEN })) });
  assert.equal(out.status, 'no_send_permission');
  assert.ok(!JSON.stringify(out).includes(TOKEN));
  assert.equal(D.readConfig(db, ENV).channels.order.status, 'no_send_permission');
});
await t('Check channel: 404 → not_found; 403 → no_access', async () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  D.saveChannel(db, 'auth', { channel_id: CH_AUTH, enabled: true }, ENV);
  assert.equal((await D.checkChannel(db, 'auth', ENV, { fetchImpl: mockFetch(() => resp(404)) })).status, 'not_found');
  assert.equal((await D.checkChannel(db, 'auth', ENV, { fetchImpl: mockFetch(() => resp(403)) })).status, 'no_access');
});
await t('Check channel: 200 → ok with channel name', async () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  D.saveChannel(db, 'auth', { channel_id: CH_AUTH, enabled: true }, ENV);
  const out = await D.checkChannel(db, 'auth', ENV, { fetchImpl: mockFetch(() => resp(200, { name: 'login-logs' })) });
  assert.equal(out.ok, true);
  assert.equal(out.channel_name, 'login-logs');
});
await t('admin test actions are rate-limited (second call inside window refused)', () => {
  const key = `k-${Math.random()}`;
  assert.equal(D.claimAction(key, 30000, 1000), true);
  assert.equal(D.claimAction(key, 30000, 20000), false);
  assert.equal(D.claimAction(key, 30000, 31001), true);
});
await t('Discord error messages never include the response body or token', async () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: true }, ENV);
  const out = await D.sendTestLog(db, 'order', ENV, { fetchImpl: mockFetch(() => resp(500, { message: `echo ${TOKEN}` })) });
  assert.equal(out.status, 'unreachable');
  assert.ok(!out.error.includes(TOKEN));
});

console.log('== Order created');
await t('order created: one row when enabled, none when disabled', () => {
  const db = newDb();
  const o = mkOrder(db);
  assert.equal(D.enqueueOrderCreated(db, o.id, 1000).queued, false);
  D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: true }, ENV);
  assert.equal(D.enqueueOrderCreated(db, o.id, 1000).queued, true);
  assert.equal(outbox(db, 'order').length, 1);
});
await t('repeated order events do not create duplicate notifications', () => {
  const db = newDb();
  D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: true }, ENV);
  const o = mkOrder(db);
  D.enqueueOrderCreated(db, o.id, 1000);
  D.enqueueOrderCreated(db, o.id, 2000);
  D.enqueueOrderCreated(db, o.id, 3000);
  assert.equal(outbox(db, 'order').length, 1);
});
await t('order embed contains required fields, IST timestamp, ₹ price, no token or password', () => {
  const db = newDb();
  D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: true }, ENV);
  const o = mkOrder(db, { price: 123456, status: 'PENDING' });
  D.enqueueOrderCreated(db, o.id, 1000);
  const payload = outbox(db, 'order')[0].payload_json;
  const e = JSON.parse(payload);
  const names = e.fields.map((f) => f.name);
  for (const n of ['Order ID', 'Customer ID', 'Customer', 'Service name', 'Service ID', 'Provider', 'Quantity', 'Customer selling price', 'Initial status']) assert.ok(names.includes(n), n);
  assert.ok(payload.includes('₹1,234.56'));
  assert.ok(payload.includes(o.ref));
  assert.ok(!/password|password_hash|enc:v1|api_key/i.test(payload));
});

console.log('== Profit logs');
const profitEmbed = (db) => JSON.parse(outbox(db, 'profit').at(-1).payload_json);
const field = (e, name) => e.fields.find((f) => f.name === name)?.value;
await t('USD cost converted at the configured rate: ₹100 sale, $0.50 cost at ₹100/USD → profit ₹50, margin 50%', () => {
  const db = newDb();
  D.saveChannel(db, 'profit', { channel_id: CH_PROFIT, enabled: true }, ENV);
  const o = mkOrder(db, { price: 10000, charge: 0.5, currency: 'USD', status: 'COMPLETED' });
  const r = D.recordOrderClosed(db, o.id, 'COMPLETED', 5000);
  assert.equal(r.financials.cost_inr, 5000);
  assert.equal(r.financials.profit_inr, 5000);
  assert.equal(r.financials.margin_pct, 50);
  const e = profitEmbed(db);
  assert.equal(e.title, '💰 Order profit · completed');
  assert.equal(field(e, 'Actual profit'), '₹50.00');
  assert.equal(field(e, 'Profit margin'), '50.00%');
});
await t('INR-billed supplier: cost taken directly in paise', () => {
  const db = newDb();
  const o = mkOrder(db, { price: 10000, charge: 30, currency: 'INR', status: 'COMPLETED' });
  const r = D.recordOrderClosed(db, o.id, 'COMPLETED', 5000);
  assert.equal(r.financials.cost_inr, 3000);
  assert.equal(r.financials.profit_inr, 7000);
});
await t('missing provider cost: cost_status missing, profit and margin not calculated', () => {
  const db = newDb();
  D.saveChannel(db, 'profit', { channel_id: CH_PROFIT, enabled: true }, ENV);
  const o = mkOrder(db, { price: 10000, charge: null, status: 'COMPLETED' });
  const r = D.recordOrderClosed(db, o.id, 'COMPLETED', 5000);
  assert.equal(r.financials.cost_status, 'missing');
  assert.equal(r.financials.profit_inr, null);
  assert.equal(r.financials.margin_pct, null);
  assert.ok(field(profitEmbed(db), 'Actual provider cost').startsWith('Missing'));
  assert.equal(field(profitEmbed(db), 'Actual profit'), 'Not calculated');
});
await t('demo supplier cost is labelled unverified, never reported as profit', () => {
  const db = newDb();
  const o = mkOrder(db, { provider: 2, price: 10000, charge: 0.5, status: 'COMPLETED' });
  const r = D.recordOrderClosed(db, o.id, 'COMPLETED', 5000);
  assert.equal(r.financials.cost_status, 'demo_unverified');
  assert.equal(r.financials.profit_inr, null);
});
await t('unsupported supplier currency is flagged, profit not calculated', () => {
  const db = newDb();
  const o = mkOrder(db, { price: 10000, charge: 1, currency: 'EUR', status: 'COMPLETED' });
  assert.equal(D.recordOrderClosed(db, o.id, 'COMPLETED', 5000).financials.cost_status, 'unsupported_currency');
});
await t('USD cost without a valid exchange rate is not converted (unsupported)', () => {
  const db = newDb();
  const o = mkOrder(db, { price: 10000, charge: 0.5, currency: 'USD', status: 'COMPLETED' });
  db.prepare("DELETE FROM settings WHERE key='exchange_rate'").run();
  assert.equal(D.recordOrderClosed(db, o.id, 'COMPLETED', 5000).financials.cost_status, 'unsupported_currency');
});
await t('zero-value order: no division by zero, margin null, profit 0 with zero cost', () => {
  const db = newDb();
  const o = mkOrder(db, { price: 0, charge: 0, status: 'COMPLETED' });
  const r = D.recordOrderClosed(db, o.id, 'COMPLETED', 5000);
  assert.equal(r.financials.realized_inr, 0);
  assert.equal(r.financials.profit_inr, 0);
  assert.equal(r.financials.margin_pct, null);
});
await t('partial refund: realized = charged − refunded, profit uses realized revenue, labelled as closed not completed', () => {
  const db = newDb();
  D.saveChannel(db, 'profit', { channel_id: CH_PROFIT, enabled: true }, ENV);
  const o = mkOrder(db, { price: 10000, charge: 0.5, status: 'CANCELED' });
  refund(db, o.id, 4000);
  const r = D.recordOrderClosed(db, o.id, 'CANCELED', 5000);
  assert.equal(r.financials.realized_inr, 6000);
  assert.equal(r.financials.profit_inr, 1000);
  const e = profitEmbed(db);
  assert.ok(e.title.startsWith('⚠️ Order closed'));
  assert.ok(field(e, 'Actual profit').includes('not final'));
  assert.ok(e.fields.some((f) => f.name === 'Notice'));
});
await t('cancelled order is never reported as completed profit', () => {
  const db = newDb();
  D.saveChannel(db, 'profit', { channel_id: CH_PROFIT, enabled: true }, ENV);
  const o = mkOrder(db, { price: 10000, charge: 0.5, status: 'CANCELED' });
  D.recordOrderClosed(db, o.id, 'CANCELED', 5000);
  assert.ok(!profitEmbed(db).title.includes('completed'));
});
await t('failed order with full refund: realized 0, profit 0, not counted as sale', () => {
  const db = newDb();
  D.saveChannel(db, 'profit', { channel_id: CH_PROFIT, enabled: true }, ENV);
  const o = mkOrder(db, { price: 10000, charge: 0.5, status: 'FAILED' });
  refund(db, o.id, 10000);
  const r = D.recordOrderClosed(db, o.id, 'FAILED', 5000);
  assert.equal(r.financials.realized_inr, 0);
  assert.equal(r.financials.margin_pct, null);
  assert.ok(profitEmbed(db).title.startsWith('⚠️'));
});
await t('PARTIAL order: documented limitation is shown on the embed', () => {
  const db = newDb();
  D.saveChannel(db, 'profit', { channel_id: CH_PROFIT, enabled: true }, ENV);
  const o = mkOrder(db, { price: 10000, charge: 0.5, status: 'PARTIAL' });
  D.recordOrderClosed(db, o.id, 'PARTIAL', 5000);
  assert.ok(profitEmbed(db).fields.some((f) => f.name === 'Partial order'));
});
await t('repeated completion callbacks create one snapshot and one profit log', () => {
  const db = newDb();
  D.saveChannel(db, 'profit', { channel_id: CH_PROFIT, enabled: true }, ENV);
  const o = mkOrder(db, { price: 10000, charge: 0.5, status: 'COMPLETED' });
  assert.equal(D.recordOrderClosed(db, o.id, 'COMPLETED', 5000).recorded, true);
  assert.equal(D.recordOrderClosed(db, o.id, 'COMPLETED', 6000).recorded, false);
  assert.equal(D.recordOrderClosed(db, o.id, 'COMPLETED', 7000).recorded, false);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM order_financial_snapshots WHERE order_id=?').get(o.id).c, 1);
  assert.equal(outbox(db, 'profit').length, 1);
});
await t('non-closing status is ignored', () => {
  const db = newDb();
  const o = mkOrder(db, { status: 'IN_PROGRESS' });
  assert.equal(D.recordOrderClosed(db, o.id, 'IN_PROGRESS', 5000).recorded, false);
});

console.log('== Authentication logs');
await t('login/logout/admin events are queued and mapped to readable labels', () => {
  const db = newDb();
  D.saveChannel(db, 'auth', { channel_id: CH_AUTH, enabled: true }, ENV);
  D.onSecurityEvent(db, { id: 1, userId: 2, email: 'alice@example.com', action: 'login', at: 1000 }, 1000);
  D.onSecurityEvent(db, { id: 2, userId: 2, email: 'alice@example.com', action: 'logout', at: 1001 }, 1001);
  D.onSecurityEvent(db, { id: 3, userId: 1, email: 'admin@example.com', action: 'admin_login', at: 1002 }, 1002);
  D.onSecurityEvent(db, { id: 4, userId: 1, email: 'admin@example.com', action: 'admin_logout', at: 1003 }, 1003);
  assert.equal(outbox(db, 'auth').length, 4);
  assert.ok(outbox(db, 'auth')[0].payload_json.includes('Customer login'));
});
await t('failed login is queued; blocked/rate-limited variants are queued', () => {
  const db = newDb();
  D.saveChannel(db, 'auth', { channel_id: CH_AUTH, enabled: true }, ENV);
  for (const [i, action] of ['failed_login', 'failed_client_login', 'blocked_banned_login', 'failed_admin_login', 'admin_login_rate_limited'].entries()) {
    D.onSecurityEvent(db, { id: 10 + i, userId: null, email: 'x@example.com', action, at: 2000 }, 2000);
  }
  assert.equal(outbox(db, 'auth').length, 5);
});
await t('non-auth security actions are not sent (e.g. cancel_order, balance changes)', () => {
  const db = newDb();
  D.saveChannel(db, 'auth', { channel_id: CH_AUTH, enabled: true }, ENV);
  assert.equal(D.onSecurityEvent(db, { id: 20, userId: 1, email: 'a@b.c', action: 'cancel_order', at: 1 }, 1).reason, 'not_auth');
  assert.equal(D.onSecurityEvent(db, { id: 21, userId: 1, email: 'a@b.c', action: 'admin_credit', at: 1 }, 1).reason, 'not_auth');
  assert.equal(outbox(db, 'auth').length, 0);
});
await t('auth embed masks the email and never includes passwords, hashes, tokens or cookies', () => {
  const db = newDb();
  D.saveChannel(db, 'auth', { channel_id: CH_AUTH, enabled: true }, ENV);
  D.onSecurityEvent(db, { id: 30, userId: 2, email: 'alice@example.com', action: 'failed_login', at: 1 }, 1);
  const p = outbox(db, 'auth')[0].payload_json;
  assert.ok(!p.includes('alice@example.com'));
  assert.ok(p.includes('a***@e***.com'));
  assert.ok(!/password|hash|token|cookie|session|otp|secret/i.test(p));
});
await t('security row id 0 (no lastInsertRowid) still queues every event (unique key)', () => {
  const db = newDb();
  D.saveChannel(db, 'auth', { channel_id: CH_AUTH, enabled: true }, ENV);
  for (let i = 0; i < 3; i++) D.onSecurityEvent(db, { id: 0, userId: 2, email: 'alice@example.com', action: 'login', at: 1 }, 1);
  assert.equal(outbox(db, 'auth').length, 3);
});
await t('auth events are dropped (not queued) while the auth channel is disabled', () => {
  const db = newDb();
  const r = D.onSecurityEvent(db, { id: 40, userId: 2, email: 'alice@example.com', action: 'login', at: 1 }, 1);
  assert.equal(r.queued, false);
  assert.equal(outbox(db, 'auth').length, 0);
});
await t('maskEmail handles odd input safely', () => {
  assert.equal(D.maskEmail('alice@example.com'), 'a***@e***.com');
  assert.equal(D.maskEmail('not-an-email'), '(not an email address)');
  assert.equal(D.maskEmail(''), 'unknown');
});
await t('money formatting: en-IN grouping, two decimals, negative sign', () => {
  assert.equal(D.fmtInr(12345), '₹123.45');
  assert.equal(D.fmtInr(123456789), '₹12,34,567.89');
  assert.equal(D.fmtInr(-500), '-₹5.00');
  assert.equal(D.fmtInr(null), 'Not available');
});

console.log('== Delivery worker and reliability');
const ORDER_ROW = () => { const db = newDb(); D.saveBotToken(db, TOKEN, ENV); D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: true }, ENV); const o = mkOrder(db); D.enqueueOrderCreated(db, o.id, 1000); return db; };
const now0 = 1_000_000;
await t('worker delivers a pending event and marks it delivered with the Discord message id', async () => {
  const db = ORDER_ROW();
  const f = mockFetch(() => resp(200, { id: '999' }));
  const s = await D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: f, instanceId: 'A' });
  assert.equal(s.delivered, 1);
  const row = db.prepare('SELECT status, discord_message_id, delivered_at FROM discord_outbox').get();
  assert.equal(row.status, 'delivered'); assert.equal(row.discord_message_id, '999'); assert.equal(row.delivered_at, now0);
});
await t('bot not connected: events wait (deferred), not dropped and not sent', async () => {
  const db = ORDER_ROW();
  D.disconnectBot(db, 1);
  db.prepare("UPDATE discord_outbox SET status='pending'").run();
  const f = mockFetch(() => resp(200, {}));
  const s = await D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: f });
  assert.equal(s.deferred, 1);
  assert.equal(f.calls.length, 0);
});
await t('Discord 429 with retry-after: retried at the advertised time, bounded', async () => {
  const db = ORDER_ROW();
  const s = await D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: mockFetch(() => resp(429, {}, { 'retry-after': '2' })) });
  assert.equal(s.retried, 1);
  const row = db.prepare('SELECT status, next_attempt_at, attempts FROM discord_outbox').get();
  assert.equal(row.status, 'pending'); assert.equal(row.next_attempt_at, now0 + 2000); assert.equal(row.attempts, 1);
});
await t('Discord 5xx: exponential backoff (30s, then 60s), not delivered early', async () => {
  const db = ORDER_ROW();
  await D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: mockFetch(() => resp(503)) });
  assert.equal(db.prepare('SELECT next_attempt_at FROM discord_outbox').get().next_attempt_at, now0 + 30000);
  const early = await D.deliverDueEvents(db, { env: ENV, now: () => now0 + 1000, fetchImpl: mockFetch(() => resp(200, { id: '1' })) });
  assert.equal(early.delivered, 0);
  await D.deliverDueEvents(db, { env: ENV, now: () => now0 + 30000, fetchImpl: mockFetch(() => resp(503)) });
  assert.equal(db.prepare('SELECT next_attempt_at FROM discord_outbox').get().next_attempt_at, now0 + 30000 + 60000);
});
await t('retry delay is capped at one hour', () => {
  assert.equal(D.retryDelayMs(1), 30000);
  assert.equal(D.retryDelayMs(2), 60000);
  assert.equal(D.retryDelayMs(40), 60 * 60 * 1000);
  assert.equal(D.retryDelayMs(1, 999999999), 30000);
});
await t('network error is retryable (not permanent)', async () => {
  const db = ORDER_ROW();
  const s = await D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: async () => { throw new TypeError('socket hang up'); } });
  assert.equal(s.retried, 1);
});
await t('401 invalid token: event waits (pending, not lost); bot status invalid_token', async () => {
  const db = ORDER_ROW();
  const s = await D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: mockFetch(() => resp(401)) });
  assert.equal(s.retried, 1);
  assert.equal(db.prepare('SELECT status FROM discord_outbox').get().status, 'pending');
  assert.equal(D.readConfig(db, ENV).bot.status, 'invalid_token');
});
await t('404 channel not found: event waits and channel status updated', async () => {
  const db = ORDER_ROW();
  await D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: mockFetch(() => resp(404)) });
  assert.equal(db.prepare('SELECT status FROM discord_outbox').get().status, 'pending');
  assert.equal(D.readConfig(db, ENV).channels.order.status, 'not_found');
});
await t('403 missing send permission: event waits, channel shows no_send_permission', async () => {
  const db = ORDER_ROW();
  await D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: mockFetch(() => resp(403)) });
  assert.equal(db.prepare('SELECT status FROM discord_outbox').get().status, 'pending');
  assert.equal(D.readConfig(db, ENV).channels.order.status, 'no_send_permission');
});
await t('max attempts reached: gives up with a clear last_error', async () => {
  const db = ORDER_ROW();
  db.prepare('UPDATE discord_outbox SET attempts=?').run(D.MAX_ATTEMPTS - 1);
  await D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: mockFetch(() => resp(500)) });
  const row = db.prepare('SELECT status, last_error FROM discord_outbox').get();
  assert.equal(row.status, 'failed');
  assert.ok(row.last_error.startsWith('Gave up after'));
});
await t('channel disabled after queueing: event skipped, never sent', async () => {
  const db = ORDER_ROW();
  D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: false }, ENV);
  const f = mockFetch(() => resp(200, { id: '1' }));
  const s = await D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: f });
  assert.equal(s.skipped, 1);
  assert.equal(f.calls.length, 0);
});
await t('two in-process workers deliver each event exactly once', async () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: true }, ENV);
  for (let i = 0; i < 6; i++) { const o = mkOrder(db); D.enqueueOrderCreated(db, o.id, 1000); }
  const f = mockFetch(async () => { await new Promise((r) => setTimeout(r, 5)); return resp(200, { id: 'm' }); });
  // Each tick takes at most one batch; run ticks from both instances until drained.
  for (let tick = 0; tick < 4; tick++) {
    await Promise.all([
      D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: f, instanceId: 'A', batch: 3 }),
      D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: f, instanceId: 'B', batch: 3 }),
    ]);
  }
  assert.equal(f.calls.length, 6);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM discord_outbox WHERE status='delivered'").get().c, 6);
});
await t('an event leased by another instance is not sent; expired lease is recovered', async () => {
  const db = ORDER_ROW();
  db.prepare("UPDATE discord_outbox SET status='sending', lease_until=?, lease_owner='A'").run(now0 + 60000);
  const f = mockFetch(() => resp(200, { id: '1' }));
  const during = await D.deliverDueEvents(db, { env: ENV, now: () => now0 + 1000, fetchImpl: f, instanceId: 'B' });
  assert.equal(during.delivered, 0);
  assert.equal(f.calls.length, 0);
  const after = await D.deliverDueEvents(db, { env: ENV, now: () => now0 + 120000, fetchImpl: f, instanceId: 'B' });
  assert.equal(after.delivered, 1);
});
await t('restart with pending events: rows survive and deliver after a new process starts', async () => {
  const db = ORDER_ROW();
  await D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: mockFetch(() => resp(503)) });
  const f = mockFetch(() => resp(200, { id: '5' }));
  const s = await D.deliverDueEvents(db, { env: ENV, now: () => now0 + 31000, fetchImpl: f, instanceId: 'new' });
  assert.equal(s.delivered, 1);
});
await t('duplicate-free after success: a later worker tick does not resend', async () => {
  const db = ORDER_ROW();
  const f = mockFetch(() => resp(200, { id: '1' }));
  await D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: f });
  await D.deliverDueEvents(db, { env: ENV, now: () => now0 + 999999, fetchImpl: f });
  assert.equal(f.calls.length, 1);
});
await t('delivered rows older than 30 days are pruned, recent kept, failed kept', async () => {
  const db = ORDER_ROW();
  await D.deliverDueEvents(db, { env: ENV, now: () => now0, fetchImpl: mockFetch(() => resp(200, { id: '1' })) });
  db.prepare("INSERT INTO discord_outbox (idem_key,kind,event,payload_json,status,next_attempt_at,created_at,updated_at) VALUES ('x','order','e','{}','failed',0,0,0)").run();
  assert.equal(D.pruneDelivered(db, now0 + 31 * 24 * 3600 * 1000), 1);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM discord_outbox WHERE status='failed'").get().c, 1);
});

console.log('== Migration / schema');
await t('schema applies twice without error (idempotent on SQLite)', () => {
  const db = newDb();
  db.exec(SCHEMA);
  db.exec(SCHEMA);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE name IN ('discord_outbox','order_financial_snapshots')").get().c, 2);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { console.log('FAILED:', failures.join(' | ')); process.exit(1); }
