// Second-stage supplier-sync scenarios against the real SQLite schema
// (in-memory, node:sqlite only). Covers the exact pricing example requested:
// supplier $1.00 → site $1.35 (35% minimum markup); supplier → $2.00 → $2.70; same
// price again → still $2.70; supplier → $1.00 → $1.35.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncProviderServices, tryAcquireSyncLock, releaseSyncLock } from '../server/lib/providerSync.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0; let fail = 0;
const check = (name, ok, extra = '') => { if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name} ${extra}`); } };
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-9;

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(join(ROOT, 'server/schema.sql'), 'utf8'));
  return db;
}
const GLOBAL = { type: 'percent', value: 25 };
const now = Date.now();

console.log('exact pricing example (35% minimum markup)');
{
  const db = freshDb();
  const pid = Number(db.prepare('INSERT INTO providers (name, adapter, markup_type, markup_value, created_at, updated_at) VALUES (?,?,?,?,?,?)')
    .run('Supplier', 'smmpost', 'percent', 35, now, now).lastInsertRowid);
  const provider = { id: pid, markup_type: 'percent', markup_value: 35 };
  const list = (rate) => [{ service: '500', name: 'IG Likes', category: 'Instagram', rate, min: 10, max: 10000 }];
  const sellingPrice = () => db.prepare('SELECT admin_rate FROM services WHERE provider_id=? AND provider_service_id=?').get(pid, '500').admin_rate;
  const sync = (rate) => syncProviderServices(db, { provider, list: list(rate), globalMarkup: GLOBAL });

  sync(1.00);
  check('supplier $1.00 → site $1.35', near(sellingPrice(), 1.35), `got ${sellingPrice()}`);
  sync(2.00);
  check('supplier changes to $2.00 → site $2.70', near(sellingPrice(), 2.7), `got ${sellingPrice()}`);
  sync(2.00);
  check('same $2.00 synced again → still $2.70 (not $3.645)', near(sellingPrice(), 2.7), `got ${sellingPrice()}`);
  sync(2.00); sync(2.00);
  check('several more identical syncs → still $2.70', near(sellingPrice(), 2.7), `got ${sellingPrice()}`);
  sync(1.00);
  check('supplier drops $2.00 → $1.00 → site $1.35', near(sellingPrice(), 1.35), `got ${sellingPrice()}`);
  check('exactly one row for the supplier service', db.prepare('SELECT COUNT(*) c FROM services WHERE provider_id=?').get(pid).c === 1);

  console.log('manual admin price and invalid supplier prices');
  db.prepare('UPDATE services SET admin_rate=? WHERE provider_id=?').run(3.4, pid);
  sync(2.00);
  check('manual admin price $3.40 kept when supplier changes', near(sellingPrice(), 3.4), `got ${sellingPrice()}`);
  sync(1.00);
  check('manual admin price still kept on later supplier change', near(sellingPrice(), 3.4));
  // Hand-set price equal to the derived value is indistinguishable and follows the supplier; this is documented.
  db.prepare('UPDATE services SET admin_rate=1.35, markup_value=35 WHERE provider_id=?').run(pid);
  sync(2.00);
  check('derived value (1.35 on supplier 1.00) follows supplier to 2.70', near(sellingPrice(), 2.7), `got ${sellingPrice()}`);
  for (const bad of [0, -1, 'abc', null, Infinity]) {
    const r = syncProviderServices(db, { provider, list: [{ service: '500', name: 'IG Likes', rate: bad, min: 10, max: 100 }], globalMarkup: GLOBAL });
    check(`invalid supplier rate ${String(bad)} does not change site price`, near(sellingPrice(), 2.7) && r.pulled === 1, `got ${sellingPrice()}`);
  }
  check('zero rate is counted as invalid (not silently applied)',
    syncProviderServices(db, { provider, list: [{ service: '500', name: 'IG Likes', rate: 0, min: 10, max: 100 }], globalMarkup: GLOBAL }).invalidPrice === 1);

  console.log('duplicates, new services and failures');
  const dupList = [
    { service: '600', name: 'A', rate: 1, min: 1, max: 9 },
    { service: '600', name: 'A (again)', rate: 1, min: 1, max: 9 },
  ];
  syncProviderServices(db, { provider, list: dupList, globalMarkup: GLOBAL });
  check('same supplier id twice in one batch → one row', db.prepare('SELECT COUNT(*) c FROM services WHERE provider_id=? AND provider_service_id=?').get(pid, '600').c === 1);
  const added = syncProviderServices(db, { provider, list: [{ service: '700', name: 'New', rate: 4, min: 1, max: 9 }], globalMarkup: GLOBAL });
  const newRow = db.prepare('SELECT admin_rate, status, min, max FROM services WHERE provider_id=? AND provider_service_id=?').get(pid, '700');
  check('new supplier service imported, visible, marked up once', added.added === 1 && newRow.status === 1 && near(newRow.admin_rate, 5.4), JSON.stringify(newRow));
  const before = db.prepare('SELECT COUNT(*) c, SUM(admin_rate) s FROM services WHERE provider_id=?').get(pid);
  const empty = syncProviderServices(db, { provider, list: [], globalMarkup: GLOBAL });
  const after = db.prepare('SELECT COUNT(*) c, SUM(admin_rate) s FROM services WHERE provider_id=?').get(pid);
  check('empty supplier response changes nothing', before.c === after.c && near(before.s, after.s) && empty.pulled === 0);
  check('a service missing from a later supplier list is kept, not deleted',
    syncProviderServices(db, { provider, list: [{ service: '700', name: 'New', rate: 4, min: 1, max: 9 }], globalMarkup: GLOBAL }) && db.prepare('SELECT COUNT(*) c FROM services WHERE provider_id=? AND provider_service_id=?').get(pid, '600').c === 1);
  check('no service status is changed by a sync', db.prepare('SELECT COUNT(*) c FROM services WHERE provider_id=? AND status<>1').get(pid).c === 0);

  console.log('historical orders');
  db.prepare('INSERT INTO users (email, password_hash, role, created_at) VALUES (?,?,?,?)').run('c@example.test', 'x', 'client', now);
  const svcId = db.prepare('SELECT id FROM services WHERE provider_id=? AND provider_service_id=?').get(pid, '500').id;
  db.prepare(`INSERT INTO orders (order_ref, user_id, service_id, provider_id, link, quantity, price_inr, base_cost_inr, status, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run('ORD-1', 1, svcId, pid, 'https://x', 1000, 25000, 20000, 'COMPLETED', now, now);
  syncProviderServices(db, { provider, list: list(3.00), globalMarkup: GLOBAL });
  const o = db.prepare('SELECT price_inr, base_cost_inr, status FROM orders WHERE order_ref=?').get('ORD-1');
  check('historical order keeps its price and cost after supplier change', o.price_inr === 25000 && o.base_cost_inr === 20000 && o.status === 'COMPLETED', JSON.stringify(o));
  check('sync never writes to orders', db.prepare('SELECT COUNT(*) c FROM orders').get().c === 1);

  console.log('single-flight lock');
  check('first acquire succeeds', tryAcquireSyncLock() === true);
  check('second acquire while running is refused', tryAcquireSyncLock() === false);
  releaseSyncLock();
  check('lock is available again after release', tryAcquireSyncLock() === true);
  releaseSyncLock();
}

console.log(`\nsupplier sync scenarios: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
