// "Clear Dashboard Data": statistics restart from a stored time; no record is touched.
// Real database, temp file.
// Run: node --import ./scripts/support/register-dotenv-stub.mjs scripts/test-dashboard-reset.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = mkdtempSync(path.join(tmpdir(), 'dash-reset-'));
process.env.DB_FILE = path.join(DIR, 'reset.db');
process.env.ADMIN_EMAIL_1 = 'admin@example.test';
process.env.ADMIN_PASSWORD_1 = 'not-a-real-password-test-only';

const { getDb, setSetting } = await import(path.join(ROOT, 'server', 'db.js'));
const A = await import(path.join(ROOT, 'server', 'lib', 'analytics.js'));

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); }
};

const db = getDb();
const NOW = Date.now();
db.prepare("INSERT INTO users (email,password_hash,role,name,created_at,wallet_balance,total_spent_inr) VALUES ('buyer@example.test','x','client','Buyer',0,5000,3480)").run();
const user = Number(db.prepare("SELECT id FROM users WHERE email='buyer@example.test'").get().id);
const ins = db.prepare(`INSERT INTO orders (order_ref,user_id,link,quantity,price_inr,base_cost_inr,status,created_at,updated_at)
                        VALUES (?,?,'https://example.test',10,?,?,?,?,?)`);
ins.run('R1', user, 1000, 600, 'COMPLETED', NOW - 5000, NOW - 5000);
ins.run('R2', user, 2480, 1000, 'COMPLETED', NOW - 4000, NOW - 4000);
db.prepare(`INSERT INTO deposits (user_id,currency,amount_usd,amount_inr,status,created_at,expires_at)
            VALUES (?,'LTC',100,9000,'confirmed',?,?)`).run(user, NOW - 3000, NOW + 86400000);

const snapshot = () => JSON.stringify({
  users: db.prepare('SELECT id,email,wallet_balance,total_spent_inr FROM users ORDER BY id').all(),
  orders: db.prepare('SELECT * FROM orders ORDER BY id').all(),
  deposits: db.prepare('SELECT * FROM deposits ORDER BY id').all(),
  tx: db.prepare('SELECT * FROM transactions ORDER BY id').all(),
});
const before = snapshot();

t('before a reset the dashboard shows the full history', () => {
  assert.equal(A.statsFloor(), 0);
  assert.equal(A.profitMetrics().overall.profitInr, 400 + 1480);
  assert.equal(A.depositStats().total, 9000);
  assert.equal(A.platformStats().orders, 2);
  assert.equal(A.platformStats().totalSpentInr, 3480);
  assert.equal(A.periodSummary('lifetime').depositsInr, 9000);
});

setSetting(A.STATS_FROM_KEY, NOW);

t('after a reset profit, deposits, spending and order counts restart at zero', () => {
  assert.equal(A.profitMetrics().overall.profitInr, 0);
  assert.equal(A.profitMetrics().daily.orders, 0);
  assert.equal(A.depositStats().total, 0);
  assert.equal(A.depositStats().today, 0);
  assert.equal(A.platformStats().orders, 0);
  assert.equal(A.platformStats().totalSpentInr, 0);
  for (const p of A.DASHBOARD_PERIODS) {
    const s = A.periodSummary(p);
    assert.equal(s.profit.profitInr, 0, p); assert.equal(s.depositsInr, 0, p);
    assert.equal(A.urgentPanel(p).orders.total, 0, p); assert.equal(A.urgentPanel(p).mvp, null, p);
  }
  assert.ok(A.dailySeries(14).every((d) => d.profitInr === 0 && d.depositsInr === 0 && d.orders === 0));
});

t('users and services stay real totals (inventory, not statistics)', () => {
  assert.equal(A.platformStats().users, db.prepare("SELECT COUNT(*) c FROM users WHERE role='client'").get().c);
  assert.ok(A.platformStats().users >= 1);
});

t('no user, order, wallet, deposit or transaction record changed', () => {
  assert.equal(snapshot(), before);
});

t('new activity after the reset is counted', () => {
  ins.run('R3', user, 700, 200, 'COMPLETED', NOW, NOW);
  assert.equal(A.profitMetrics().overall.profitInr, 500);
  assert.equal(A.platformStats().orders, 1);
  assert.equal(A.platformStats().totalSpentInr, 700);
});

t('restoring (clearing the stored time) brings the full history back', () => {
  setSetting(A.STATS_FROM_KEY, 0);
  assert.equal(A.statsFloor(), 0);
  assert.equal(A.profitMetrics().overall.profitInr, 400 + 1480 + 500);
  assert.equal(A.depositStats().total, 9000);
});

t('route handlers only touch the one setting (no DELETE or UPDATE SQL)', () => {
  const src = readFileSync(path.join(ROOT, 'server/routes/admin.finance.js'), 'utf8');
  const a = src.indexOf("dashboardRouter.post('/reset-stats'");
  const b = src.indexOf("dashboardRouter.get('/supplier-balances'");
  const block = src.slice(a, b);
  assert.ok(a > 0 && b > a);
  assert.ok(!/DELETE\s+FROM|UPDATE\s+\w+\s+SET|INSERT\s+INTO|DROP\s/i.test(block));
  assert.ok(/confirm !== true/.test(block), 'needs explicit confirmation');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
