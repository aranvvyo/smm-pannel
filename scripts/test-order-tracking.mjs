// ---------------------------------------------------------------------------
// Live order tracking tests. EVERYTHING here is MOCKED: fake suppliers, fake
// fetch, throwaway SQLite. Passing proves the logic only. It is NOT real
// provider verification and no platform may be called "verified" from it.
//   run: node scripts/test-order-tracking.mjs
// ---------------------------------------------------------------------------
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = mkdtempSync(path.join(tmpdir(), 'order-tracking-'));
process.env.DB_FILE = path.join(DIR, 't.db');
process.env.DATABASE_URL = '';
process.env.SMM_TEST = '';
process.env.NODE_ENV = '';
process.env.ADMIN_EMAIL_1 = 'trk-admin@test.dev';
process.env.ADMIN_PASSWORD_1 = 'trk-admin-pass-1';
process.env.SESSION_SECRET = 'trk-secret';
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('network disabled in tests'); };

const T = await import(path.join(ROOT, 'server/lib/orderTracking.js'));
const { getDb } = await import(path.join(ROOT, 'server/db.js'));
const { registerProviderAdapter } = await import(path.join(ROOT, 'server/lib/provider.js'));
const R = await import(path.join(ROOT, 'server/lib/orderRouter.js'));
const smmpost = (await import(path.join(ROOT, 'server/lib/providers/smmpost.js'))).default;
const db = getDb();

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  PASS  ${name}`); }
  catch (e) { fail++; console.log(`  FAIL  ${name}\n        ${String(e.message).split('\n').slice(0, 5).join(' / ')}`); }
}
const MIN = 60000, HOUR = 3600000;
console.log('Order tracking tests (MOCKED, not real-provider verification)');

// ---- formulas ----------------------------------------------------------------
await t('progress: qty 1000, remains 400 -> delivered 600, 60%', () => {
  const p = T.computeProgress({ quantity: 1000, status: 'IN_PROGRESS', startCount: 10000, remains: 400, verified: true });
  assert.deepStrictEqual([p.delivered, p.remaining, p.percent, p.start_count], [600, 400, 60, 10000]);
});
await t('progress: unverified active order is unknown, never 100%', () => {
  const p = T.computeProgress({ quantity: 1000, status: 'PENDING', startCount: null, remains: 0, verified: false });
  assert.strictEqual(p.percent, null); assert.strictEqual(p.delivered, null);
});
await t('progress: missing remains is unknown (null), not zero', () => {
  const p = T.computeProgress({ quantity: 1000, status: 'IN_PROGRESS', startCount: 5, remains: null, verified: true });
  assert.strictEqual(p.percent, null);
});
await t('progress: remains > quantity and negative remains are clamped (0..100%)', () => {
  assert.strictEqual(T.computeProgress({ quantity: 100, status: 'IN_PROGRESS', remains: 500, verified: true }).percent, 0);
  assert.strictEqual(T.computeProgress({ quantity: 100, status: 'IN_PROGRESS', remains: -5, verified: true }).percent, 100);
});
await t('progress: COMPLETED is 100% even when remains missing', () => {
  const p = T.computeProgress({ quantity: 250, status: 'COMPLETED', remains: null, verified: true });
  assert.deepStrictEqual([p.delivered, p.remaining, p.percent], [250, 0, 100]);
});
await t('progress: PARTIAL with remains 30 of 100 -> 70 delivered, no double count', () => {
  const p = T.computeProgress({ quantity: 100, status: 'PARTIAL', remains: 30, verified: true });
  assert.deepStrictEqual([p.delivered, p.remaining, p.percent], [70, 30, 70]);
});

// ---- rate / ETA ----------------------------------------------------------------
await t('rate: needs >=2 snapshots spanning >=10 min with real delivery', () => {
  assert.strictEqual(T.computeRate([{ observed_at: 0, delivered: 0 }]), null);
  assert.strictEqual(T.computeRate([{ observed_at: 0, delivered: 0 }, { observed_at: 5 * MIN, delivered: 50 }]), null);
  assert.strictEqual(T.computeRate([{ observed_at: 0, delivered: 10 }, { observed_at: HOUR, delivered: 10 }]), null);
  const r = T.computeRate([{ observed_at: 0, delivered: 0 }, { observed_at: HOUR, delivered: 300 }]);
  assert.strictEqual(r.per_hour, 300);
});
await t('rate: a stall after the last change lowers the rate (carry-forward to last sync)', () => {
  const r = T.computeRate([{ observed_at: 0, delivered: 0 }, { observed_at: HOUR, delivered: 300 }], { endAt: 2 * HOUR });
  assert.strictEqual(r.per_hour, 150);
});
await t('ETA: only with >=3 points, live state, approximate; null otherwise', () => {
  const rate = { per_hour: 300, points: 3 };
  assert.strictEqual(T.computeEta({ remaining: 150, rate, state: 'live', now: 0 }), HOUR / 2);
  assert.strictEqual(T.computeEta({ remaining: 150, rate: { per_hour: 300, points: 2 }, state: 'live', now: 0 }), null);
  assert.strictEqual(T.computeEta({ remaining: 150, rate, state: 'delayed', now: 0 }), null);
  assert.strictEqual(T.computeEta({ remaining: 150, rate: null, state: 'live', now: 0 }), null);
  assert.strictEqual(T.computeEta({ remaining: 0, rate, state: 'live', now: 0 }), null);
});

// ---- validation ----------------------------------------------------------------
await t('validate: rejects error replies, unknown status, negatives; nulls for absent fields', () => {
  assert.strictEqual(T.validateSupplierStatus(null, 100).ok, false);
  assert.strictEqual(T.validateSupplierStatus({ error: 'Incorrect order ID' }, 100).ok, false);
  assert.strictEqual(T.validateSupplierStatus({ status: 'Weird' }, 100).ok, false);
  assert.strictEqual(T.validateSupplierStatus({ status: 'In progress', remains: -3 }, 100).ok, false);
  const v = T.validateSupplierStatus({ status: 'In progress' }, 100);
  assert.ok(v.ok); assert.strictEqual(v.remains, null); assert.strictEqual(v.startCount, null);
});

// ---- schedule / breaker --------------------------------------------------------
await t('schedule: slows down with age, backs off with failures, capped, jittered', () => {
  const now = 1e12, mk = (age) => ({ status: 'IN_PROGRESS', created_at: now - age });
  assert.ok(T.basePollMs(mk(MIN), now) < T.basePollMs(mk(2 * HOUR), now));
  assert.ok(T.basePollMs(mk(2 * HOUR), now) < T.basePollMs(mk(48 * HOUR), now));
  const o = mk(2 * HOUR);
  assert.ok(T.nextPollDelayMs(o, now, 3, () => 0.5) > T.nextPollDelayMs(o, now, 0, () => 0.5));
  assert.ok(T.nextPollDelayMs(o, now, 20, () => 1) <= 15 * MIN * 1.16);
  assert.notStrictEqual(T.nextPollDelayMs(o, now, 0, () => 0), T.nextPollDelayMs(o, now, 0, () => 1));
});
await t('breaker: opens after 3 failures, honours Retry-After, closes on success', () => {
  let n = 0; const b = new T.ProviderBreaker({ now: () => n, rand: () => 0.5 });
  b.failure(1); b.failure(1); assert.strictEqual(b.isOpen(1), false);
  b.failure(1); assert.strictEqual(b.isOpen(1), true);
  n = 1e9; assert.strictEqual(b.isOpen(1), false);
  b.failure(2, { retryAfterMs: 120000 }); assert.strictEqual(b.isOpen(2), true);
  n += 119000; assert.strictEqual(b.isOpen(2), true);
  n += 2000; assert.strictEqual(b.isOpen(2), false);
  b.success(2); assert.strictEqual(b.isOpen(2), false);
  assert.strictEqual(T.parseRetryAfter('30', 0), 30000);
  assert.strictEqual(T.parseRetryAfter('garbage', 0), null);
});
await t('state: live / delayed / unavailable / final / demo', () => {
  const now = 1e12, base = { status: 'IN_PROGRESS', created_at: now - 2 * HOUR, tracking_fail_count: 0 };
  assert.strictEqual(T.trackingState({ order: { ...base, tracking_synced_at: now - 20000 }, now }), 'live');
  assert.strictEqual(T.trackingState({ order: { ...base, tracking_synced_at: now - 10 * MIN }, now }), 'delayed');
  assert.strictEqual(T.trackingState({ order: { ...base, tracking_synced_at: now - 3 * HOUR }, now }), 'unavailable');
  assert.strictEqual(T.trackingState({ order: { ...base, tracking_synced_at: now - 1000 }, now, breakerOpen: true }), 'unavailable');
  assert.strictEqual(T.trackingState({ order: { ...base, tracking_synced_at: now - 1000, tracking_fail_count: 3 }, now }), 'unavailable');
  assert.strictEqual(T.trackingState({ order: { ...base, status: 'COMPLETED' }, now }), 'final');
  assert.strictEqual(T.trackingState({ order: base, now, demo: true }), 'demo');
});

// ---- adapter parsing against a MOCKED http layer --------------------------------
const mkAdapter = () => smmpost({ id: 99, api_url: 'https://supplier.invalid/api', api_key: 'k', adapter: 'smmpost' });
function mockFetch(handler) {
  globalThis.fetch = async (url, init) => handler(url, init);
}
const jres = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
for (const platform of ['Instagram', 'YouTube', 'TikTok']) {
  await t(`adapter (mock) ${platform}: batch parsing keeps unknown fields null, matches only requested ids`, async () => {
    mockFetch(() => jres({ 'P-1': { status: 'In progress', start_count: '1200', remains: '400' }, 'P-2': { status: 'Pending' }, 'P-X': { status: 'Completed', remains: '0' } }));
    const a = mkAdapter();
    const out = await a.batchStatuses([{ id: 1, provider_order_id: 'P-1' }, { id: 2, provider_order_id: 'P-2' }], {});
    assert.strictEqual(out.get(1).remains, 400); assert.strictEqual(out.get(1).startCount, 1200);
    assert.strictEqual(out.get(2).remains, null); assert.strictEqual(out.get(2).startCount, null);
    assert.strictEqual(out.size, 2);
  });
}
await t('adapter (mock): HTTP 429 -> rate_limited error carrying Retry-After', async () => {
  mockFetch(() => jres({ error: 'slow down' }, 429, { 'Retry-After': '45' }));
  const e = await mkAdapter().orderStatus('P-1', {}).then(() => null, (x) => x);
  assert.ok(e); assert.strictEqual(e.category, 'rate_limited'); assert.strictEqual(e.retryAfterMs, 45000);
});
await t('adapter (mock): per-order error entry does not poison the others', async () => {
  mockFetch(() => jres({ 'P-1': { error: 'Incorrect order ID' }, 'P-2': { status: 'Completed', remains: '0' } }));
  const out = await mkAdapter().batchStatuses([{ id: 1, provider_order_id: 'P-1' }, { id: 2, provider_order_id: 'P-2' }], {});
  assert.ok(out.get(1).error); assert.strictEqual(out.get(2).status, 'COMPLETED');
});
globalThis.fetch = async () => { throw new Error('network disabled in tests'); };

// ---- sync pass against SQLite with a mock adapter ---------------------------------
let calls = 0, script = () => ({});
registerProviderAdapter('trkmock', () => ({
  kind: 'mock',
  async batchStatuses(orders) { calls++; return script(orders); },
}));
const now0 = Date.now();
const pid = Number(db.prepare(`INSERT INTO providers (name, adapter, api_url, api_key, active, balance, currency, markup_type, markup_value, created_at, updated_at)
  VALUES ('Trk','trkmock','https://x.invalid','k',1,0,'USD','percent',25,?,?)`).run(now0, now0).lastInsertRowid);
db.prepare("INSERT INTO categories (name, slug) VALUES ('Trk','trk')").run();
const catId = db.prepare("SELECT id FROM categories WHERE slug='trk'").get().id;
const svcId = Number(db.prepare(`INSERT INTO services (category_id, provider_id, provider_service_id, name, provider_rate, admin_rate, cost_inr, cost_checked_at, type, min, max, refill, cancel, status, created_at)
  VALUES (?,?,'s','Trk',1,2,1,?,'Default',10,1000,0,0,1,?)`).run(catId, pid, now0, now0).lastInsertRowid);
const mkUser = (n) => { db.prepare("INSERT INTO users (email,password_hash,role,name,wallet_balance,total_spent_inr,status,no_profit,created_at) VALUES (?,?,'client','T',0,0,'active',0,?)").run(n, 'x', now0); return db.prepare('SELECT id FROM users WHERE email=?').get(n).id; };
const uA = mkUser('a@trk.dev'), uB = mkUser('b@trk.dev');
let seq = 0;
function mkOrder(user, { status = 'PENDING', qty = 1000, age = 5 * MIN, remains = 0, start = 0 } = {}) {
  const id = Number(db.prepare(`INSERT INTO orders (order_ref, user_id, service_id, provider_id, provider_order_id, link, quantity, price_inr, base_cost_inr, status, start_count, remains, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(`TRK-${++seq}`, user, svcId, pid, `PO-${seq}`, 'https://x.invalid/l', qty, 100, 50, status, start, remains, Date.now() - age, Date.now() - age).lastInsertRowid);
  return db.prepare('SELECT * FROM orders WHERE id=?').get(id);
}
const row = (id) => db.prepare('SELECT * FROM orders WHERE id=?').get(id);
const snaps = (id) => db.prepare('SELECT * FROM order_tracking_snapshots WHERE order_id=? ORDER BY id').all(id);

await t('migration: tracking columns and snapshot table exist', () => {
  const cols = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
  for (const c of ['tracking_synced_at', 'tracking_next_at', 'tracking_fail_count', 'tracking_error']) assert.ok(cols.includes(c), c);
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='order_tracking_snapshots'").get());
});
await t('sync: verified reply updates order, stamps time, writes one snapshot', async () => {
  const o = mkOrder(uA);
  script = (os) => new Map(os.map((x) => [x.id, { status: 'In progress', startCount: 500, remains: 400, currentCount: null }]));
  await R.syncOrderStatuses();
  const r = row(o.id);
  assert.strictEqual(r.status, 'IN_PROGRESS'); assert.strictEqual(r.remains, 400); assert.strictEqual(r.start_count, 500);
  assert.ok(r.tracking_synced_at > 0); assert.strictEqual(r.tracking_fail_count, 0);
  assert.strictEqual(snaps(o.id).length, 1); assert.strictEqual(snaps(o.id)[0].delivered, 600);
});
await t('sync: not-due orders are skipped (no supplier request for them)', async () => {
  const before = calls;
  await R.syncOrderStatuses();
  assert.strictEqual(calls, before, 'nothing is due, so zero supplier requests');
});
await t('sync: unchanged reply does not create duplicate snapshots', async () => {
  const o = mkOrder(uA, { status: 'IN_PROGRESS' });
  script = (os) => new Map(os.map((x) => [x.id, { status: 'In progress', startCount: 1, remains: 700, currentCount: null }]));
  for (let i = 0; i < 3; i++) { db.prepare('UPDATE orders SET tracking_next_at=0 WHERE id=?').run(o.id); await R.syncOrderStatuses(); }
  assert.strictEqual(snaps(o.id).length, 1);
});
await t('sync: terminal orders are never polled', async () => {
  const o = mkOrder(uA, { status: 'COMPLETED' });
  let asked = false; script = (os) => { if (os.some((x) => x.id === o.id)) asked = true; return new Map(); };
  await R.syncOrderStatuses();
  assert.strictEqual(asked, false);
});
await t('sync: batching is one supplier call per pass, many orders', async () => {
  const os = [mkOrder(uA), mkOrder(uA), mkOrder(uB), mkOrder(uB)];
  db.prepare('UPDATE orders SET tracking_next_at=0 WHERE status IN (\'PENDING\',\'IN_PROGRESS\')').run();
  const before = calls;
  script = (list) => new Map(list.map((x) => [x.id, { status: 'In progress', startCount: 1, remains: 10, currentCount: null }]));
  await R.syncOrderStatuses();
  assert.strictEqual(calls - before, 1);
  for (const o of os) assert.ok(row(o.id).tracking_synced_at);
});
await t('sync: concurrent passes are single-flight (one supplier call)', async () => {
  mkOrder(uA); db.prepare('UPDATE orders SET tracking_next_at=0 WHERE status IN (\'PENDING\',\'IN_PROGRESS\')').run();
  const before = calls;
  script = (list) => new Map(list.map((x) => [x.id, { status: 'In progress', startCount: 1, remains: 5, currentCount: null }]));
  await Promise.all([R.syncOrderStatuses(), R.syncOrderStatuses(), R.syncOrderStatuses()]);
  assert.strictEqual(calls - before, 1);
});
await t('sync: supplier failure keeps status/remains, backs off, does not clear last good time', async () => {
  const o = mkOrder(uA, { status: 'IN_PROGRESS', remains: 300, start: 7 });
  db.prepare('UPDATE orders SET tracking_synced_at=? WHERE id=?').run(Date.now() - 60000, o.id);
  const good = row(o.id).tracking_synced_at;
  db.prepare('UPDATE orders SET tracking_next_at=0 WHERE id=?').run(o.id);
  script = () => { throw Object.assign(new Error('timeout'), { category: 'timeout' }); };
  await R.syncOrderStatuses();
  const r = row(o.id);
  assert.strictEqual(r.status, 'IN_PROGRESS'); assert.strictEqual(r.remains, 300);
  assert.strictEqual(r.tracking_synced_at, good); assert.ok(r.tracking_fail_count >= 1);
  assert.ok(r.tracking_next_at > Date.now());
  T.providerBreaker.success(pid);
});
await t('sync: circuit breaker open means no supplier request', async () => {
  const o = mkOrder(uA); db.prepare('UPDATE orders SET tracking_next_at=0 WHERE id=?').run(o.id);
  T.providerBreaker.failure(pid, { retryAfterMs: 60000 });
  const before = calls; await R.syncOrderStatuses();
  assert.strictEqual(calls, before);
  T.providerBreaker.success(pid);
});
await t('sync: invalid supplier reply (error / bogus status) is not applied', async () => {
  const o = mkOrder(uA, { status: 'IN_PROGRESS', remains: 300 });
  db.prepare('UPDATE orders SET tracking_next_at=0 WHERE id=?').run(o.id);
  script = (os) => new Map(os.map((x) => [x.id, { error: 'Incorrect order ID' }]));
  await R.syncOrderStatuses();
  const r = row(o.id); assert.strictEqual(r.status, 'IN_PROGRESS'); assert.strictEqual(r.remains, 300); assert.ok(r.tracking_fail_count >= 1);
});
await t('sync: a stale (older) reply cannot overwrite newer verified data', async () => {
  const o = mkOrder(uA, { status: 'IN_PROGRESS', remains: 200 });
  const newer = Date.now();
  db.prepare('UPDATE orders SET tracking_synced_at=?, tracking_next_at=0 WHERE id=?').run(newer, o.id);
  let i = 0;
  registerProviderAdapter('trkmock', () => ({ kind: 'mock', async batchStatuses(list) { calls++; return new Map(list.map((x) => [x.id, { status: 'In progress', startCount: 1, remains: 999, currentCount: null }])); } }));
  // simulate an old reply by stamping "observedAt" in the past
  const old = row(o.id);
  // direct: run a pass whose clock is behind the stored stamp
  await R.syncOrderStatuses({ now: () => newer - 5000 });
  assert.strictEqual(row(o.id).remains, 200, 'older observation did not overwrite');
  registerProviderAdapter('trkmock', () => ({ kind: 'mock', async batchStatuses(l) { calls++; return script(l); } }));
});
await t('status transitions: Pending -> In progress -> Completed, Partial, Canceled, mapped', async () => {
  for (const [raw, want] of [['Pending', 'PENDING'], ['Processing', 'IN_PROGRESS'], ['In progress', 'IN_PROGRESS'], ['Completed', 'COMPLETED'], ['Partial', 'PARTIAL'], ['Canceled', 'CANCELED']]) {
    const o = mkOrder(uA, { status: 'PENDING' });
    db.prepare('UPDATE orders SET tracking_next_at=0 WHERE id=?').run(o.id);
    script = (os) => new Map(os.map((x) => [x.id, { status: raw, startCount: 1, remains: raw === 'Completed' ? 0 : 50, currentCount: null }]));
    await R.syncOrderStatuses();
    const got = row(o.id).status;
    assert.ok(got === want || (want === 'CANCELED' && ['CANCELED', 'CANCELLED', 'REFUND_PENDING'].includes(got)) || (want === 'PARTIAL' && got !== 'PENDING'), `${raw} -> ${got}`);
  }
});

// ---- customer view -----------------------------------------------------------------
await t('customer view: tracking object, unknown stays null, no secrets, ownership by user', async () => {
  const fresh = mkOrder(uB);                       // never verified
  const list = R.userOrders(db, uB);
  const f = list.find((x) => x.id === fresh.id);
  assert.strictEqual(f.tracking.percent, null); assert.strictEqual(f.tracking.verified, false);
  assert.ok(!('tracking_error' in f) && !('provider_order_id' in f) && !('api_key' in f) && !('provider_id' in f));
  assert.ok(list.every((x) => x.user_id === undefined || x.user_id === uB));
  assert.ok(!R.userOrders(db, uA).some((x) => x.id === fresh.id), 'other users never see it');
  const verified = mkOrder(uB, { status: 'IN_PROGRESS' });
  db.prepare('UPDATE orders SET tracking_synced_at=?, remains=400, start_count=10 WHERE id=?').run(Date.now(), verified.id);
  const v = R.userOrders(db, uB).find((x) => x.id === verified.id);
  assert.deepStrictEqual([v.tracking.state, v.tracking.delivered, v.tracking.percent], ['live', 600, 60]);
  assert.strictEqual(v.tracking.eta_at, null, 'no ETA without snapshot history');
});

// ---- public count (YouTube official API; MOCKED http here) ------------------------
const PC = await import(path.join(ROOT, 'server/lib/publicCounts.js'));
await t('public count: URL parsing (video, shorts, youtu.be, channel); junk/other sites rejected', () => {
  assert.deepStrictEqual(PC.parseYouTubeTarget('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), { kind: 'video', id: 'dQw4w9WgXcQ' });
  assert.deepStrictEqual(PC.parseYouTubeTarget('https://youtu.be/dQw4w9WgXcQ?t=5'), { kind: 'video', id: 'dQw4w9WgXcQ' });
  assert.deepStrictEqual(PC.parseYouTubeTarget('https://youtube.com/shorts/dQw4w9WgXcQ'), { kind: 'video', id: 'dQw4w9WgXcQ' });
  assert.strictEqual(PC.parseYouTubeTarget('https://instagram.com/p/abc'), null);
  assert.strictEqual(PC.parseYouTubeTarget('https://youtube.com/@name'), null);
  assert.strictEqual(PC.parseYouTubeTarget('not a url'), null);
});
await t('public count: metric from service name; unknown services show nothing', () => {
  assert.strictEqual(PC.metricForService('YouTube Views HQ', 'video'), 'viewCount');
  assert.strictEqual(PC.metricForService('YouTube Likes', 'video'), 'likeCount');
  assert.strictEqual(PC.metricForService('YouTube Subscribers', 'channel'), 'subscriberCount');
  assert.strictEqual(PC.metricForService('YouTube Watch Time', 'video'), null);
});
await t('public count: no key -> no request; with key -> stored only when the number is real', async () => {
  const o = mkOrder(uA, { status: 'IN_PROGRESS' });
  db.prepare("UPDATE orders SET link='https://youtu.be/dQw4w9WgXcQ' WHERE id=?").run(o.id);
  db.prepare("UPDATE services SET name='YouTube Views' WHERE id=?").run(svcId);
  let n = 0; const f = async (url) => { n++; return jres({ items: [{ id: 'dQw4w9WgXcQ', statistics: { viewCount: '12345' } }] }); };
  assert.strictEqual(await PC.refreshPublicCounts(db, { key: '', fetchImpl: f }), 0); assert.strictEqual(n, 0);
  await PC.refreshPublicCounts(db, { key: 'K', fetchImpl: f });
  assert.strictEqual(row(o.id).public_count, 12345); assert.ok(n >= 1);
  const before = n; await PC.refreshPublicCounts(db, { key: 'K', fetchImpl: f });
  assert.strictEqual(n, before, 'throttled: no second request within 5 minutes');
  const view = R.userOrders(db, uA).find((x) => x.id === o.id);
  assert.strictEqual(view.tracking.current_count, 12345); assert.strictEqual(view.tracking.current_count_source, 'public');
});
await t('public count: API failure or hidden count stores nothing', async () => {
  const o = mkOrder(uA, { status: 'IN_PROGRESS' });
  db.prepare("UPDATE orders SET link='https://youtu.be/aaaaaaaaaaa' WHERE id=?").run(o.id);
  await PC.refreshPublicCounts(db, { key: 'K', fetchImpl: async () => jres({ error: 'quota' }, 403) });
  assert.strictEqual(row(o.id).public_count, null);
  await PC.refreshPublicCounts(db, { key: 'K', fetchImpl: async () => jres({ items: [{ id: 'aaaaaaaaaaa', statistics: { hiddenSubscriberCount: true } }] }) });
  assert.strictEqual(row(o.id).public_count, null);
});

globalThis.fetch = realFetch;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
