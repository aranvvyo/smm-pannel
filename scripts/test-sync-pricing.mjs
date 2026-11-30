// Supplier price sync: selling-price behaviour against the real SQLite schema.
// Uses an in-memory database and node:sqlite only (no network, no packages).
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncProviderServices, resolveSyncedAdminRate } from '../server/lib/providerSync.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
let fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
};
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6;

const db = new DatabaseSync(':memory:');
db.exec(readFileSync(join(ROOT, 'server/schema.sql'), 'utf8'));
const now = Date.now();
const pid = Number(db.prepare(
  `INSERT INTO providers (name, adapter, markup_type, markup_value, created_at, updated_at) VALUES (?,?,?,?,?,?)`
).run('Test supplier', 'smmpost', 'percent', 25, now, now).lastInsertRowid);
const GLOBAL = { type: 'percent', value: 25 };
const svc = (rate, extra = {}) => ({ service: '101', name: 'IG Followers', category: 'Instagram', rate, min: 10, max: 1000, ...extra });
const row = (sid = '101') => db.prepare('SELECT * FROM services WHERE provider_id=? AND provider_service_id=?').get(pid, sid);
const count = () => db.prepare('SELECT COUNT(*) c FROM services WHERE provider_id=?').get(pid).c;

console.log('supplier price sync');

// 1. New service: markup applied once to the supplier rate.
let r = syncProviderServices(db, { provider: { id: pid, markup_type: 'percent', markup_value: 25 }, list: [svc(1)], globalMarkup: GLOBAL });
check('new service: selling = supplier + 35% (25% raised to the 35% minimum)', near(row().admin_rate, 1.35), `got ${row().admin_rate}`);
check('new service: sync reports one add', r.added === 1 && r.updated === 0);

// 2. Same list again: no duplicate, no double markup.
r = syncProviderServices(db, { provider: { id: pid, markup_type: 'percent', markup_value: 25 }, list: [svc(1)], globalMarkup: GLOBAL });
check('repeat sync: still one row', count() === 1);
check('repeat sync: no double markup (1.35 stays 1.35)', near(row().admin_rate, 1.35), `got ${row().admin_rate}`);
check('repeat sync: no price change reported', r.priceChanges.length === 0);

// 3. Supplier price increase flows through to the selling price.
r = syncProviderServices(db, { provider: { id: pid, markup_type: 'percent', markup_value: 25 }, list: [svc(2)], globalMarkup: GLOBAL });
check('increase: selling follows supplier (cost 1.00 → 2.00, sell 2.70)', near(row().admin_rate, 2.7), `got ${row().admin_rate}`);
check('increase: change is recorded', r.priceChanges.length === 1 && r.priceChanges[0].provider_rate_to === 2);

// 4. Supplier price decrease also applies.
syncProviderServices(db, { provider: { id: pid, markup_type: 'percent', markup_value: 25 }, list: [svc(0.8)], globalMarkup: GLOBAL });
check('decrease: selling follows supplier (cost 2.00 → 0.80, sell 1.08)', near(row().admin_rate, 1.08), `got ${row().admin_rate}`);

// 5. Zero / negative supplier prices are never written.
let before = row();
r = syncProviderServices(db, { provider: { id: pid, markup_type: 'percent', markup_value: 25 }, list: [svc(0)], globalMarkup: GLOBAL });
check('zero supplier rate: selling price kept', near(row().admin_rate, before.admin_rate));
check('zero supplier rate: provider rate kept', near(row().provider_rate, 0.8));
check('zero supplier rate: counted as invalid', r.invalidPrice === 1);
r = syncProviderServices(db, { provider: { id: pid, markup_type: 'percent', markup_value: 25 }, list: [svc(-3)], globalMarkup: GLOBAL });
check('negative supplier rate: selling price kept', near(row().admin_rate, before.admin_rate));
r = syncProviderServices(db, { provider: { id: pid, markup_type: 'percent', markup_value: 25 }, list: [svc('abc')], globalMarkup: GLOBAL });
check('non-numeric supplier rate: skipped, row untouched', near(row().admin_rate, before.admin_rate) && r.skipped === 1);

// 6. Zero-rate new service is not created at all.
r = syncProviderServices(db, { provider: { id: pid, markup_type: 'percent', markup_value: 25 }, list: [svc(0, { service: '777', name: 'Broken' })], globalMarkup: GLOBAL });
check('zero-rate new service is not inserted', row('777') === undefined && r.invalidPrice === 1);

// 7. Admin override is kept when the supplier price changes.
db.prepare('UPDATE services SET admin_rate=? WHERE provider_id=? AND provider_service_id=?').run(5, pid, '101');
r = syncProviderServices(db, { provider: { id: pid, markup_type: 'percent', markup_value: 25 }, list: [svc(3)], globalMarkup: GLOBAL });
check('admin override (5.00) kept through a supplier change', near(row().admin_rate, 5), `got ${row().admin_rate}`);
check('override counted', r.overrides === 1);
check('supplier rate still refreshed under an override', near(row().provider_rate, 3));

// 8. Fixed markup on an existing derived row reprices with the fixed amount.
db.prepare('UPDATE services SET admin_rate=?, markup_type=?, markup_value=? WHERE provider_id=? AND provider_service_id=?')
  .run(4.5, 'fixed', 1.5, pid, '101');
syncProviderServices(db, { provider: { id: pid, markup_type: 'fixed', markup_value: 1.5 }, list: [svc(3)], globalMarkup: GLOBAL });
check('fixed markup: derived row reprices to 3 + 1.5 = 4.5', near(row().admin_rate, 4.5), `got ${row().admin_rate}`);

// 9. Idempotent over many repeats.
for (let i = 0; i < 5; i++) syncProviderServices(db, { provider: { id: pid, markup_type: 'fixed', markup_value: 1.5 }, list: [svc(3)], globalMarkup: GLOBAL });
check('five repeats: still 4.5, still one row', near(row().admin_rate, 4.5) && count() === 1, `got ${row().admin_rate} rows ${count()}`);

// 10. Pure decision helper.
const d1 = resolveSyncedAdminRate({ provider_rate: 1, admin_rate: 1.25, markup_type: 'percent', markup_value: 25 }, 2, GLOBAL);
check('helper: stored 1.25 is below the minimum for cost 2 → repriced to 2.7', d1.action === 'repriced' && near(d1.adminRate, 2.7));
const d2 = resolveSyncedAdminRate({ provider_rate: 1, admin_rate: 9, markup_type: 'percent', markup_value: 25 }, 2, GLOBAL);
check('helper: override → kept at 9', d2.action === 'override' && near(d2.adminRate, 9));
const d3 = resolveSyncedAdminRate(null, 1, GLOBAL);
check('helper: new service → 35% minimum (25% requested)', d3.action === 'new' && near(d3.adminRate, 1.35));

console.log(`\nsupplier price sync: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
