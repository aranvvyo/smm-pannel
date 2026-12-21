// Admin Discord configuration, guild check, activity log, unified log filters,
// manual retry and health snapshot. Uses node:sqlite with the real schema; fetch is
// mocked, so no real Discord API call is made.
// Run: node scripts/test-discord-admin-config.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as D from '../server/lib/discordLogs.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(path.join(here, '..', 'server', 'schema.sql'), 'utf8');
const ENV = { BACKUP_ENCRYPTION_KEY: 'test-only-key-0123456789-abcdefghijklmnop' };
const TOKEN = 'FAKE.CONFIG.TOKEN-abcdefghijklmnopqrstuvwxyz0123456789';
const GUILD = '923456789012345678';
const CH_ORDER = '123456789012345678';

let passed = 0; const failures = [];
async function t(name, fn) {
  try { await fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failures.push(name); console.log(`FAIL  ${name}\n      ${String(e.message).split('\n').slice(0, 8).join(' | ')}`); }
}

function newDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.exec("INSERT INTO settings (key,value) VALUES ('exchange_rate','100')");
  db.exec(`INSERT INTO users (id,email,password_hash,role,name,created_at) VALUES (1,'admin@example.com','x','admin','Admin',0),(2,'alice@example.com','x','client','Alice',0)`);
  db.exec(`INSERT INTO providers (id,name,adapter,currency,created_at,updated_at) VALUES (1,'Supplier A','smmpost','USD',0,0)`);
  db.exec(`INSERT INTO categories (id,name,slug) VALUES (1,'Followers','followers')`);
  db.exec(`INSERT INTO services (id,category_id,provider_id,name,provider_rate,admin_rate,created_at) VALUES (1,1,1,'Instagram Followers',0,0,0)`);
  return db;
}
function mkOrder(db) {
  const r = db.prepare(`INSERT INTO orders (order_ref,user_id,service_id,provider_id,link,quantity,price_inr,base_cost_inr,discount_inr,status,provider_charge,provider_currency,created_at,updated_at)
    VALUES ('ORD-CFG-1',2,1,1,'https://example.com/p',100,10000,0,0,'PENDING',0.5,'USD',1000,1000)`).run();
  const id = Number(r.lastInsertRowid);
  db.prepare(`INSERT INTO transactions (user_id,type,amount_inr,balance_after,ref_id,created_at) VALUES (2,'order',-10000,0,?,1000)`).run(id);
  return id;
}
const mockFetch = (handler) => { const calls = []; const f = async (url, init) => { calls.push({ url, init }); return handler(url, init, calls.length); }; f.calls = calls; return f; };
const resp = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) });

console.log('== Token security');
await t('two saves of the same token produce different ciphertext (random IV)', () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  const a = db.prepare("SELECT value FROM settings WHERE key='discord_logs_token_enc'").get().value;
  D.saveBotToken(db, TOKEN, ENV);
  const b = db.prepare("SELECT value FROM settings WHERE key='discord_logs_token_enc'").get().value;
  assert.notEqual(a, b);
  assert.equal(D.readConfig(db, ENV).bot.token_usable, true);
});

console.log('== Bot enable switch');
await t('bot can be turned off without losing the token or channels', () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: true }, ENV);
  const cfg = D.setBotEnabled(db, false);
  assert.equal(cfg.bot.enabled, false);
  assert.equal(cfg.bot.token_saved, true);
  assert.equal(cfg.channels.order.enabled, true);
  assert.equal(D.setBotEnabled(db, true).bot.enabled, true);
});
await t('worker sends nothing while the bot is switched off; events stay pending', async () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: true }, ENV);
  D.enqueueOrderCreated(db, mkOrder(db), 1000);
  D.setBotEnabled(db, false);
  const f = mockFetch(() => resp(200, { id: '1' }));
  const s = await D.deliverDueEvents(db, { env: ENV, now: () => 2000, fetchImpl: f });
  assert.equal(s.deferred, 1);
  assert.equal(f.calls.length, 0);
  assert.equal(db.prepare('SELECT status FROM discord_outbox').get().status, 'pending');
  D.setBotEnabled(db, true);
  const s2 = await D.deliverDueEvents(db, { env: ENV, now: () => 3000, fetchImpl: f });
  assert.equal(s2.delivered, 1);
});

console.log('== Guild (server)');
await t('guild ID validation accepts 17–20 digits, refuses letters/short/number', () => {
  const db = newDb();
  for (const bad of ['abc', '1234', '123456789012345678901']) {
    assert.throws(() => D.saveGuild(db, { guild_id: bad }, ENV), (e) => e.status === 400, bad);
  }
  assert.throws(() => D.saveGuild(db, { guild_id: 923456789012345678 }, ENV), (e) => e.status === 400);
  const cfg = D.saveGuild(db, { guild_id: GUILD }, ENV);
  assert.equal(cfg.guild.id, GUILD);
  assert.equal(cfg.guild.valid, true);
  assert.equal(cfg.guild.status, 'not_checked');
  assert.equal(D.saveGuild(db, { guild_id: '' }, ENV).guild.status, 'not_set');
});
await t('guild check: success stores name and ok; 403/404 → bot not in server; 401 → invalid token', async () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  D.saveGuild(db, { guild_id: GUILD }, ENV);
  const ok = await D.checkGuild(db, ENV, { fetchImpl: mockFetch(() => resp(200, { id: GUILD, name: 'InstaSMM HQ' })) });
  assert.equal(ok.ok, true);
  assert.equal(D.readConfig(db, ENV).guild.name, 'InstaSMM HQ');
  assert.equal(D.readConfig(db, ENV).guild.status, 'ok');
  const no = await D.checkGuild(db, ENV, { fetchImpl: mockFetch(() => resp(403)) });
  assert.equal(no.ok, false); assert.equal(no.status, 'no_access');
  assert.ok(/not in this server/i.test(no.error));
  assert.equal((await D.checkGuild(db, ENV, { fetchImpl: mockFetch(() => resp(404)) })).status, 'not_found');
  assert.equal((await D.checkGuild(db, ENV, { fetchImpl: mockFetch(() => resp(401)) })).status, 'invalid_token');
});
await t('channel check flags a channel that belongs to a different server', async () => {
  const db = newDb();
  D.saveBotToken(db, TOKEN, ENV);
  D.saveGuild(db, { guild_id: GUILD }, ENV);
  D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: true }, ENV);
  const out = await D.checkChannel(db, 'order', ENV, { fetchImpl: mockFetch(() => resp(200, { name: 'orders', guild_id: '111111111111111111' })) });
  assert.equal(out.ok, false);
  assert.equal(out.status, 'wrong_guild');
  assert.equal(D.readConfig(db, ENV).channels.order.status, 'wrong_guild');
});
await t('guild check without saved bot token is refused cleanly', async () => {
  const db = newDb();
  D.saveGuild(db, { guild_id: GUILD }, ENV);
  await assert.rejects(() => D.checkGuild(db, ENV, { fetchImpl: mockFetch(() => resp(200, {})) }), (e) => e.status === 400);
});

console.log('== Activity and unified logs');
function seedLogs(db) {
  D.saveBotToken(db, TOKEN, ENV);
  D.saveGuild(db, { guild_id: GUILD }, ENV);
  D.saveChannel(db, 'order', { channel_id: CH_ORDER, enabled: true }, ENV);
  const oid = mkOrder(db);
  D.enqueueOrderCreated(db, oid, 1000);
  // keep a pre-upgrade style row (no order_id column filled)
  D.recordActivity(db, { event: 'bot_test', action: 'Bot connection test', status: 'ok', actor: 'admin@example.com', detail: 'Connected as InstaBot', now: 2000 });
  D.recordActivity(db, { event: 'guild_check', action: 'Server check', status: 'failed', error: 'The bot is not in this server.', guildId: GUILD, now: 2100 });
  db.prepare(`INSERT INTO discord_interaction_log (interaction_id,type,custom_id,actor,outcome,latency_ms,created_at) VALUES ('i1',3,'inr:7:approve','99','handled',40,2200),('i2',3,'inr:7:deny','99','error',10,2300)`).run();
  return oid;
}
await t('outbox row stores channel, order ref and customer id; activity rows are recorded', () => {
  const db = newDb();
  seedLogs(db);
  const row = db.prepare('SELECT channel_id, order_id, user_id FROM discord_outbox').get();
  assert.equal(row.channel_id, CH_ORDER); assert.equal(row.order_id, 'ORD-CFG-1'); assert.equal(Number(row.user_id), 2);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM discord_activity').get().c, 2);
});
await t('event list shows all sources newest first with related ids', () => {
  const db = newDb();
  seedLogs(db);
  const out = D.listDiscordEvents(db, {}, ENV);
  assert.equal(out.total, 5);
  assert.deepEqual(out.items.map((i) => i.source), ['command', 'command', 'connection', 'connection', 'notification']);
  const notif = out.items.find((i) => i.source === 'notification');
  assert.equal(notif.order_id, 'ORD-CFG-1'); assert.equal(notif.user_id, 2);
  assert.equal(notif.channel_id, CH_ORDER); assert.equal(notif.guild_id, GUILD);
  assert.equal(notif.action, 'New order notification');
  assert.equal(notif.can_retry, false);
});
await t('filters: success / failed / pending / notification / command / connection', () => {
  const db = newDb();
  seedLogs(db);
  assert.equal(D.listDiscordEvents(db, { type: 'connection' }, ENV).total, 2);
  assert.equal(D.listDiscordEvents(db, { type: 'command' }, ENV).total, 2);
  assert.equal(D.listDiscordEvents(db, { type: 'notification' }, ENV).total, 1);
  assert.equal(D.listDiscordEvents(db, { type: 'pending' }, ENV).total, 1);
  assert.equal(D.listDiscordEvents(db, { type: 'success' }, ENV).total, 2);
  assert.equal(D.listDiscordEvents(db, { type: 'failed' }, ENV).total, 2);
  assert.throws(() => D.listDiscordEvents(db, { type: 'bogus' }, ENV), (e) => e.status === 400);
});
await t('search, date range and pagination work', () => {
  const db = newDb();
  seedLogs(db);
  assert.equal(D.listDiscordEvents(db, { search: 'ORD-CFG-1' }, ENV).total, 1);
  assert.equal(D.listDiscordEvents(db, { search: 'not in this server' }, ENV).total, 1);
  assert.equal(D.listDiscordEvents(db, { from: 2050, to: 2250 }, ENV).total, 2);
  assert.equal(D.listDiscordEvents(db, { from: 5000 }, ENV).total, 0);
  const p1 = D.listDiscordEvents(db, { limit: 2, page: 1 }, ENV);
  const p2 = D.listDiscordEvents(db, { limit: 2, page: 2 }, ENV);
  assert.equal(p1.items.length, 2); assert.equal(p2.items.length, 2); assert.equal(p1.pages, 3);
  assert.notEqual(p1.items[0].event_id, p2.items[0].event_id);
  assert.throws(() => D.listDiscordEvents(db, { from: 'x' }, ENV), (e) => e.status === 400);
  assert.throws(() => D.listDiscordEvents(db, { from: 10, to: 5 }, ENV), (e) => e.status === 400);
});
await t('log output never contains the bot token', () => {
  const db = newDb();
  seedLogs(db);
  const out = JSON.stringify(D.listDiscordEvents(db, {}, ENV));
  assert.ok(!out.includes(TOKEN));
  assert.ok(!out.includes('enc:v1:'));
});

console.log('== Manual retry');
await t('failed notification can be retried once and is protected from resend after delivery', async () => {
  const db = newDb();
  seedLogs(db);
  const id = db.prepare('SELECT id FROM discord_outbox').get().id;
  db.prepare("UPDATE discord_outbox SET status='failed', attempts=8, last_error='Gave up' WHERE id=?").run(id);
  const listed = D.listDiscordEvents(db, { type: 'failed' }, ENV);
  assert.ok(listed.items.some((i) => i.event_id === `outbox:${id}` && i.can_retry === true));
  const out = D.retryFailedEvent(db, `outbox:${id}`, 5000);
  assert.equal(out.ok, true);
  const row = db.prepare('SELECT status, attempts, last_error, next_attempt_at FROM discord_outbox WHERE id=?').get(id);
  assert.equal(row.status, 'pending'); assert.equal(Number(row.attempts), 0); assert.equal(row.last_error, null);
  // deliver
  const f = mockFetch(() => resp(200, { id: 'm1' }));
  await D.deliverDueEvents(db, { env: ENV, now: () => 6000, fetchImpl: f });
  assert.equal(f.calls.length, 1);
  // a delivered event can never be retried
  assert.throws(() => D.retryFailedEvent(db, `outbox:${id}`, 7000), (e) => e.status === 409);
  await D.deliverDueEvents(db, { env: ENV, now: () => 9000, fetchImpl: f });
  assert.equal(f.calls.length, 1, 'no duplicate message');
});
await t('pending or unknown events are refused; bad ids are refused', () => {
  const db = newDb();
  seedLogs(db);
  const id = db.prepare('SELECT id FROM discord_outbox').get().id;
  assert.throws(() => D.retryFailedEvent(db, `outbox:${id}`), (e) => e.status === 409);
  assert.throws(() => D.retryFailedEvent(db, 'activity:1'), (e) => e.status === 400);
  assert.throws(() => D.retryFailedEvent(db, 'outbox:999'), (e) => e.status === 404);
});

console.log('== Duplicate prevention counter');
await t('repeated events increment duplicates prevented; health reports it', () => {
  const db = newDb();
  const oid = seedLogs(db);
  const before = D.healthSnapshot(db, ENV).duplicates_prevented;
  D.enqueueOrderCreated(db, oid, 5000);
  D.enqueueOrderCreated(db, oid, 6000);
  const after = D.healthSnapshot(db, ENV);
  assert.equal(after.duplicates_prevented, before + 2);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM discord_outbox').get().c, 1);
});

console.log('== Health');
await t('health reports status counts and last error', () => {
  const db = newDb();
  seedLogs(db);
  assert.equal(D.healthSnapshot(db, ENV).status, 'degraded'); // token saved but never tested
  const f = mockFetch(() => resp(200, { id: '42', username: 'InstaBot' }));
  return D.testBot(db, ENV, { fetchImpl: f }).then(async () => {
    await D.checkGuild(db, ENV, { fetchImpl: mockFetch(() => resp(200, { id: GUILD, name: 'Server' })) });
    const h = D.healthSnapshot(db, ENV);
    assert.equal(h.status, 'healthy');
    assert.equal(h.bot_online, true);
    assert.equal(h.guild_connected, true);
    assert.equal(h.pending_notifications, 1);
    assert.equal(h.events_processed, 1);
    assert.ok(h.last_successful_event > 0);
  });
});
await t('health: disabled, not configured, invalid token and failed events are reported clearly', () => {
  const db = newDb();
  assert.equal(D.healthSnapshot(db, ENV).status, 'not_configured');
  D.saveBotToken(db, TOKEN, ENV);
  D.setBotEnabled(db, false);
  assert.equal(D.healthSnapshot(db, ENV).status, 'disabled');
  D.setBotEnabled(db, true);
  db.prepare("UPDATE settings SET value='invalid_token' WHERE key='discord_logs_bot_status'").run();
  const h = D.healthSnapshot(db, ENV);
  assert.equal(h.status, 'action_needed');
  assert.equal(h.api_connectivity, 'auth_failed');
  return D.testBot(db, ENV, { fetchImpl: mockFetch(() => resp(401)) }).then((out) => {
    const h2 = D.healthSnapshot(db, ENV);
    assert.equal(out.ok, false);
    assert.ok(h2.last_error.includes('token'));
    assert.ok(!JSON.stringify(h2).includes(TOKEN));
  });
});
await t('failed event clears from pending and sets last_error', async () => {
  const db = newDb();
  seedLogs(db);
  db.prepare("UPDATE discord_outbox SET attempts=7").run();
  await D.deliverDueEvents(db, { env: ENV, now: () => 5000, fetchImpl: mockFetch(() => resp(500)) });
  const h = D.healthSnapshot(db, ENV);
  assert.equal(h.failed_events, 1);
  assert.equal(h.pending_notifications, 0);
  assert.ok(h.last_error && h.last_error.message.includes('unavailable'));
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { console.log('FAILED:', failures.join(' | ')); process.exit(1); }
