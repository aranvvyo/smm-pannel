// Popular category: ranked from real recent orders, visible services only, capped.
// Run: node scripts/test-popular-category.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { popularServiceIds, POPULAR_CATEGORY_ID, POPULAR_LIMIT } = await import(path.join(ROOT, 'server', 'lib', 'popularServices.js'));
const { buildClientCatalog } = await import(path.join(ROOT, 'server', 'lib', 'clientCatalog.js'));

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); }
};

const DIR = mkdtempSync(path.join(tmpdir(), 'popular-'));
const db = new DatabaseSync(path.join(DIR, 'popular.db'));
db.exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY, service_id INTEGER, user_id INTEGER, status TEXT, created_at INTEGER)`);
const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
const DAY = 86400000;
let oid = 0;
const order = (service, user, status, daysAgo) => {
  oid++;
  db.prepare('INSERT INTO orders (id, service_id, user_id, status, created_at) VALUES (?,?,?,?,?)')
    .run(oid, service, user, status, NOW - daysAgo * DAY);
};
// service 10: 3 customers, 4 orders → top
for (const u of [1, 2, 3]) order(10, u, 'COMPLETED', 1);
order(10, 1, 'PARTIAL', 2);
// service 20: 2 customers, 5 orders (more orders but fewer customers)
order(20, 1, 'COMPLETED', 1); order(20, 1, 'COMPLETED', 1); order(20, 1, 'COMPLETED', 2);
order(20, 2, 'COMPLETED', 3); order(20, 2, 'COMPLETED', 3);
// service 30: only cancelled, refunded or failed orders → must not rank
order(30, 4, 'CANCELED', 1); order(30, 5, 'REFUNDED', 1); order(30, 6, 'FAILED', 1);
// service 40: only orders older than 30 days → must not rank
order(40, 7, 'COMPLETED', 45);
// service 50: one customer, one order
order(50, 8, 'COMPLETED', 1);

console.log('\nranking from real orders');
t('ranks by distinct customers first, then order count', () => {
  const ids = popularServiceIds(db, { now: NOW });
  assert.deepEqual(ids, [10, 20, 50]);
});
t('cancelled, refunded and failed orders do not create demand', () => {
  assert.equal(popularServiceIds(db, { now: NOW }).includes(30), false);
});
t('orders outside the 30-day window do not count', () => {
  assert.equal(popularServiceIds(db, { now: NOW }).includes(40), false);
});
t('an empty order table gives an empty list', () => {
  const empty = new DatabaseSync(':memory:');
  empty.exec('CREATE TABLE orders (id INTEGER, service_id INTEGER, user_id INTEGER, status TEXT, created_at INTEGER)');
  assert.deepEqual(popularServiceIds(empty, { now: NOW }), []);
});

// Catalog fixtures: visible services unless noted.
const NOW_MS = Date.now();
const svc = (id, cat, extra = {}) => ({
  id, category_id: cat, provider_id: 1, provider_service_id: String(1000 + id), name: `Service ${id}`,
  description: null, speed_hint: null, type: 'Default', quality: null, min: 10, max: 1000,
  provider_rate: 1, admin_rate: 1.5, cost_inr: 1, cost_checked_at: NOW_MS, refill: 0, cancel: 0, status: 1,
  ...extra,
});
const categories = [{ id: 1, name: 'Instagram', slug: 'cat-instagram-aaaaaaaa', icon: 'instagram' }];
const allCategories = [{ id: 1, name: 'Instagram' }];
const providers = [{ id: 1, active: 1 }];
const services = [
  svc(10, 1), svc(20, 1), svc(50, 1),
  svc(60, 1, { status: 0 }),           // hidden by admin → never in Popular
  svc(70, 1, { admin_rate: 0 }),       // invalid price → never in Popular
];
const build = (popularIds, extra = {}) => buildClientCatalog({ categories, allCategories, services, providers, popularIds, ...extra });

console.log('\nPopular category in the catalog');
t('no Popular category when there is no demand data', () => {
  const { categories: out } = build([]);
  assert.equal(out.some((c) => c.popular), false);
});
t('Popular is first, uses the server id, and lists ranked visible services', () => {
  const { categories: out } = build([10, 20, 50]);
  assert.equal(out[0].popular, true);
  assert.equal(out[0].id, POPULAR_CATEGORY_ID);
  assert.deepEqual(out[0].services.map((s) => s.id), [10, 20, 50]);
});
t('hidden and unsellable services never appear in Popular', () => {
  const { categories: out } = build([60, 70, 10]);
  assert.deepEqual(out[0].services.map((s) => s.id), [10]);
});
t('each popular service keeps its real category id', () => {
  const { categories: out } = build([10, 20]);
  for (const s of out[0].services) assert.equal(s.category_id, 1);
});
t('Popular is capped at the limit', () => {
  const many = Array.from({ length: 30 }, (_, i) => 100 + i);
  const extra = many.map((id) => svc(id, 1));
  const out = buildClientCatalog({ categories, allCategories, services: [...services, ...extra], providers, popularIds: many });
  assert.equal(out.categories[0].services.length, POPULAR_LIMIT);
});
t('ids that are not in the catalog are skipped, not invented', () => {
  const { categories: out } = build([999999, 10]);
  assert.deepEqual(out[0].services.map((s) => s.id), [10]);
});
t('the real category still lists its services', () => {
  const { categories: out } = build([10]);
  const real = out.find((c) => c.id === 1);
  // Since the catalog lists every service, the unorderable one (70) is listed in its real category, marked.
  assert.deepEqual(real.services.map((s) => s.id).sort((a, b) => a - b), [10, 20, 50, 70]);
  assert.equal(real.services.find((s) => s.id === 70).orderable, false);
});

console.log(`\npopular category tests: ${passed} passed, ${failed} failed`);
db.close();
rmSync(DIR, { recursive: true, force: true });
if (failed) process.exitCode = 1;
