import { getDb, getSetting } from '../db.js';
import { startOfISTDay, startOfISTMonth } from './ist.js';

// Admin analytics. Profit = what the owner keeps after the supplier cost, netted
// for money given back. Per order:
//   revenue  = price_inr − refunds credited to the customer for that order
//   cost     = base_cost_inr − the supplier's approved refund (if any)
//   profit   = revenue − cost
// Orders with FAILED status are left out (nothing was delivered or charged).
// Orders with no recorded supplier cost are NOT guessed: they are left out of the
// profit totals and counted in missingCostOrders, so the owner can see the gap.
// All money is integer paise.

const EXCLUDED_STATUSES = ['FAILED'];
const DAY_MS = 24 * 60 * 60 * 1000;

// "Clear Dashboard Data" only moves this start time forward. Every statistic below
// counts from it, so profit, spending and deposits restart at zero. No order, user,
// wallet or deposit record is changed or deleted; clearing the setting brings the
// full history back.
export const STATS_FROM_KEY = 'dashboard_stats_from';
export function statsFloor() {
  const n = Number(getSetting(STATS_FROM_KEY));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function clamp01(n) {
  return Math.min(1, Math.max(0, n));
}

// Order-level rows for [fromMs, toMs), with refunds and approved supplier refunds joined in.
function orderRows(fromMs, toMs) {
  fromMs = Math.max(fromMs, statsFloor());
  const placeholders = EXCLUDED_STATUSES.map(() => '?').join(',');
  return getDb().prepare(
    `SELECT o.id, o.price_inr, o.base_cost_inr,
            COALESCE((SELECT SUM(t.amount_inr) FROM transactions t
                       WHERE t.type = 'refund' AND t.ref_id = o.id AND t.user_id = o.user_id), 0) AS refunded_inr,
            (SELECT rc.supplier_refund FROM refund_candidates rc WHERE rc.order_id = o.id AND rc.status = 'approved' LIMIT 1) AS supplier_refund,
            (SELECT rc.supplier_base FROM refund_candidates rc WHERE rc.order_id = o.id AND rc.status = 'approved' LIMIT 1) AS supplier_base
       FROM orders o
      WHERE o.created_at >= ? AND o.created_at < ? AND o.status NOT IN (${placeholders})`
  ).all(fromMs, toMs, ...EXCLUDED_STATUSES);
}

// Profit for one period, from the order rows above. Pure arithmetic on those rows.
export function profitBetween(fromMs, toMs) {
  let revenue = 0;
  let cost = 0;
  let orders = 0;
  let missingCostOrders = 0;
  for (const o of orderRows(fromMs, toMs)) {
    if (o.base_cost_inr === null || o.base_cost_inr === undefined) {
      missingCostOrders += 1;
      continue;
    }
    const price = Math.max(0, Math.round(Number(o.price_inr) || 0));
    const refunded = Math.max(0, Math.round(Number(o.refunded_inr) || 0));
    const baseCost = Math.max(0, Math.round(Number(o.base_cost_inr) || 0));
    const sRefund = Number(o.supplier_refund);
    const sBase = Number(o.supplier_base);
    const supplierBack = Number.isFinite(sRefund) && Number.isFinite(sBase) && sBase > 0
      ? clamp01(sRefund / sBase) : 0;
    const netRevenue = price - refunded;
    const netCost = Math.round(baseCost * (1 - supplierBack));
    revenue += netRevenue;
    cost += netCost;
    orders += 1;
  }
  return {
    revenueInr: revenue,
    costInr: cost,
    profitInr: revenue - cost,
    orders,
    missingCostOrders,
  };
}

// Margin on the money the customer paid (profit ÷ revenue), and markup on cost.
function ratios(p) {
  const marginPct = p.revenueInr > 0 ? Math.round((p.profitInr / p.revenueInr) * 10000) / 100 : 0;
  const markupPct = p.costInr > 0 ? Math.round((p.profitInr / p.costInr) * 10000) / 100 : 0;
  return { ...p, marginPct, markupPct };
}

export function profitMetrics() {
  const now = Date.now();
  const todayStart = startOfISTDay(now);
  const monthStart = startOfISTMonth(now);
  const daily = ratios(profitBetween(todayStart, todayStart + DAY_MS));
  const monthly = ratios(profitBetween(monthStart, now + 1));
  const overall = ratios(profitBetween(0, now + 1));
  return {
    // Kept under the old names so existing screens and tests keep working.
    totalRevenueInr: overall.revenueInr,
    totalCostInr: overall.costInr,
    totalProfitInr: overall.profitInr,
    profitPct: overall.markupPct,
    marginPct: overall.marginPct,
    daily,
    monthly,
    overall,
  };
}

export function depositStats() {
  const now = Date.now();
  const floor = statsFloor();
  const confirmed = getDb().prepare(
    `SELECT COALESCE(SUM(amount_inr),0) AS total,
            COUNT(*) AS count,
            COALESCE(SUM(CASE WHEN created_at >= ? THEN amount_inr ELSE 0 END),0) AS today,
            COALESCE(SUM(CASE WHEN created_at >= ? THEN amount_inr ELSE 0 END),0) AS this_month,
            COUNT(CASE WHEN created_at >= ? THEN 1 END) AS today_count,
            COUNT(CASE WHEN created_at >= ? THEN 1 END) AS this_month_count
     FROM deposits WHERE status='confirmed' AND created_at >= ?`
  ).get(startOfISTDay(now), startOfISTMonth(now), startOfISTDay(now), startOfISTMonth(now), floor);
  return confirmed;
}

export function platformStats() {
  const db = getDb();
  const floor = statsFloor();
  // After a dashboard reset, orders and spending count from the reset time. Users and
  // services are inventory, not statistics, so they are always the real totals.
  return {
    users: db.prepare(`SELECT COUNT(*) c FROM users WHERE role='client'`).get().c,
    orders: db.prepare('SELECT COUNT(*) c FROM orders WHERE created_at >= ?').get(floor).c,
    services: db.prepare('SELECT COUNT(*) c FROM services WHERE status=1').get().c,
    totalSpentInr: floor > 0
      ? db.prepare(`SELECT COALESCE(SUM(price_inr),0) c FROM orders WHERE created_at >= ? AND status <> 'FAILED'`).get(floor).c
      : db.prepare(`SELECT COALESCE(SUM(total_spent_inr),0) c FROM users WHERE role='client'`).get().c,
  };
}

// Last N days daily series (IST buckets) for the admin charts. Uses the same
// profit rules as the metrics above.
export function dailySeries(days = 14) {
  const db = getDb();
  const out = [];
  const todayStart = startOfISTDay(Date.now());
  for (let d = days - 1; d >= 0; d--) {
    const start = todayStart - d * DAY_MS;
    const end = start + DAY_MS;
    const p = profitBetween(start, end);
    const dep = db.prepare(
      `SELECT COALESCE(SUM(amount_inr),0) c FROM deposits WHERE status='confirmed' AND created_at >= ? AND created_at < ?`
    ).get(Math.max(start, statsFloor()), end);
    out.push({
      day: new Date(start + 5.5 * 3600 * 1000).toISOString().slice(0, 10),
      revenueInr: p.revenueInr,
      profitInr: p.profitInr,
      depositsInr: dep.c,
      orders: p.orders,
    });
  }
  return out;
}

// ---- Admin dashboard periods and urgent panel ------------------------------
// Period windows are IST-based. "lifetime" covers every order from the start.
export const DASHBOARD_PERIODS = ['daily', 'weekly', 'monthly', 'lifetime'];
// Orders still needing action from the owner (not finished, failed or refunded).
const OPEN_STATUSES = ['PENDING', 'SUBMITTING', 'IN_PROGRESS', 'PARTIAL'];

export function periodRange(period, now = Date.now()) {
  const todayStart = startOfISTDay(now);
  if (period === 'daily') return { from: todayStart, to: todayStart + DAY_MS, label: 'Today' };
  if (period === 'weekly') return { from: todayStart - 6 * DAY_MS, to: todayStart + DAY_MS, label: 'Last 7 days' };
  if (period === 'monthly') return { from: startOfISTMonth(now), to: now + 1, label: 'This month' };
  return { from: 0, to: now + 1, label: 'Lifetime' };
}

// Profit, revenue and deposits for one period.
export function periodSummary(period, now = Date.now()) {
  const r = periodRange(period, now);
  const floored = Math.max(r.from, statsFloor());
  const dep = getDb().prepare(
    `SELECT COALESCE(SUM(amount_inr),0) AS total, COUNT(*) AS count
       FROM deposits WHERE status='confirmed' AND created_at >= ? AND created_at < ?`
  ).get(floored, r.to);
  return {
    period,
    label: r.label,
    profit: ratios(profitBetween(r.from, r.to)),
    depositsInr: Number(dep.total) || 0,
    depositCount: Number(dep.count) || 0,
  };
}

// Urgent panel: order counts by state and the top client by spend (MVP) for the period.
// Failed orders are left out of the MVP figure, as they are from profit.
export function urgentPanel(period, now = Date.now()) {
  const db = getDb();
  const r = periodRange(period, now);
  r.from = Math.max(r.from, statsFloor());
  const rows = db.prepare(
    `SELECT status, COUNT(*) AS c FROM orders WHERE created_at >= ? AND created_at < ? GROUP BY status`
  ).all(r.from, r.to);
  const byStatus = {};
  let total = 0;
  for (const row of rows) { byStatus[row.status] = Number(row.c) || 0; total += Number(row.c) || 0; }
  const open = OPEN_STATUSES.reduce((sum, st) => sum + (byStatus[st] || 0), 0);
  const top = db.prepare(
    `SELECT u.email AS email, COUNT(o.id) AS orders, COALESCE(SUM(o.price_inr),0) AS spent_inr
       FROM orders o JOIN users u ON u.id = o.user_id
      WHERE o.created_at >= ? AND o.created_at < ? AND o.status <> 'FAILED'
      GROUP BY u.id, u.email
      ORDER BY spent_inr DESC LIMIT 1`
  ).get(r.from, r.to);
  return {
    orders: { total, open, partial: byStatus.PARTIAL || 0, failed: byStatus.FAILED || 0 },
    mvp: top ? { email: top.email, orders: Number(top.orders) || 0, spentInr: Number(top.spent_inr) || 0 } : null,
  };
}
