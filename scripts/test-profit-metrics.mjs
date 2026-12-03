// Admin profit: daily / monthly / overall, netted for customer refunds and approved
// supplier refunds, with failed orders left out. Real database, temp file.
// Run: node --import ./scripts/support/register-dotenv-stub.mjs scripts/test-profit-metrics.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = mkdtempSync(path.join(tmpdir(), 'profit-metrics-'));
process.env.DB_FILE = path.join(DIR, 'profit.db');
process.env.ADMIN_EMAIL_1 = 'admin@example.test';
process.env.ADMIN_PASSWORD_1 = 'not-a-real-password-test-only';

const { getDb } = await import(path.join(ROOT, 'server', 'db.js'));
const { profitMetrics, profitBetween } = await import(path.join(ROOT, 'server', 'lib', 'analytics.js'));

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); }
};

const db = getDb();
const NOW = Date.now();
const DAY = 86400000;
db.prepare("INSERT INTO users (email,password_hash,role,name,created_at) VALUES ('buyer@example.test','x','client','Buyer',0)").run();
const user = Number(db.prepare("SELECT id FROM users WHERE email='buyer@example.test'").get().id);
db.prepare("INSERT INTO categories (name,slug) VALUES ('Cat','cat-profit')").run();
const cat = Number(db.prepare("SELECT id FROM categories WHERE slug='cat-profit'").get().id);
db.prepare("INSERT INTO providers (name,adapter,currency,created_at,updated_at) VALUES ('Prov','smmpost','INR',0,0)").run();
const prov = Number(db.prepare("SELECT id FROM providers WHERE name='Prov'").get().id);
db.prepare(`INSERT INTO services (category_id,provider_id,name,provider_rate,admin_rate,created_at) VALUES (?,?,'Svc',1,1,0)`).run(cat, prov);
const svc = Number(db.prepare("SELECT id FROM services WHERE name='Svc'").get().id);

let seq = 0;
function order({ price, cost, status, createdAt = NOW }) {
  seq += 1;
  db.prepare(`INSERT INTO orders (order_ref,user_id,service_id,provider_id,link,quantity,price_inr,base_cost_inr,status,created_at,updated_at)
              VALUES (?,?,?,?,'https://example.test',10,?,?,?,?,?)`)
    .run(`T${seq}`, user, svc, prov, price, cost, status, createdAt, createdAt);
  return Number(db.prepare('SELECT id FROM orders WHERE order_ref=?').get(`T${seq}`).id);
}
function refund(orderId, amount) {
  db.prepare(`INSERT INTO transactions (user_id,type,amount_inr,balance_after,ref_id,meta_json,created_at)
              VALUES (?,'refund',?,0,?,'{}',?)`).run(user, amount, orderId, NOW);
}
function candidate(orderId, status, supplierBase, supplierRefund) {
  db.prepare(`INSERT INTO refund_candidates (order_id,user_id,provider_id,status,remains,quantity,user_paid_paise,supplier_base,
                supplier_refund,supplier_refund_source,suggested_paise,credited_paise,created_at,updated_at)
              VALUES (?,?,?,?,3,10,1000,?,?,'status',0,0,?,?)`)
    .run(orderId, user, prov, status, supplierBase, supplierRefund, NOW, NOW);
}

// Today's orders
const o1 = order({ price: 1000, cost: 600, status: 'COMPLETED' });               // profit 400
const o2 = order({ price: 1000, cost: 600, status: 'CANCELED' });               // refunded 400 → revenue 600, profit 0
refund(o2, 400);
const o3 = order({ price: 1000, cost: 600, status: 'PARTIAL' });                // approved supplier refund 3/10 → cost 420, profit 580
candidate(o3, 'approved', 10, 3);
const o5 = order({ price: 1000, cost: 600, status: 'PARTIAL' });                // refund still pending → full cost, profit 400
candidate(o5, 'pending', 10, 5);
order({ price: 500, cost: 0, status: 'COMPLETED' });                            // zero cost → profit 500
order({ price: 1000, cost: 600, status: 'FAILED' });                            // failed → left out
// Old order, far outside this month and this day
order({ price: 800, cost: 500, status: 'COMPLETED', createdAt: NOW - 400 * DAY }); // profit 300, overall only

const m = profitMetrics();

console.log('\nprofit netting');
t('today counts only today’s orders, netted', () => {
  assert.equal(m.daily.revenueInr, 4100);
  assert.equal(m.daily.costInr, 2220);   // 600 + 600 + 420 (approved refund 30%) + 600 + 0
  assert.equal(m.daily.profitInr, 1880);   // 400 + 0 + 580 + 400 + 500
  assert.equal(m.daily.orders, 5);
});
t('a failed order is left out of every total', () => {
  assert.equal(m.overall.orders, 6);
});
t('overall includes the old order and still nets refunds', () => {
  assert.equal(m.overall.revenueInr, 4900);
  assert.equal(m.overall.costInr, 2720);
  assert.equal(m.overall.profitInr, 2180);
});
t('monthly is never less than today and never more than overall', () => {
  assert.ok(m.monthly.profitInr >= m.daily.profitInr);
  assert.ok(m.monthly.profitInr <= m.overall.profitInr);
});
t('margin is profit ÷ revenue; markup is profit ÷ cost (overall)', () => {
  assert.equal(m.overall.marginPct, Math.round((2180 / 4900) * 10000) / 100);
  assert.equal(m.overall.markupPct, Math.round((2180 / 2720) * 10000) / 100);
});
t('the old profitPct field still reports markup on cost', () => {
  assert.equal(m.profitPct, m.overall.markupPct);
});
t('no order is counted with a missing cost', () => {
  assert.equal(m.overall.missingCostOrders, 0);
});
t('profitBetween on an empty window is zero', () => {
  const p = profitBetween(1, 2);
  assert.deepEqual([p.revenueInr, p.costInr, p.profitInr, p.orders], [0, 0, 0, 0]);
});

console.log(`\nprofit metrics: ${passed} passed, ${failed} failed`);
rmSync(DIR, { recursive: true, force: true });
if (failed) process.exitCode = 1;
