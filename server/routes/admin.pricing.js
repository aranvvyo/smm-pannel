import { Router } from 'express';
import { getDb, getExchangeRate } from '../db.js';
import { requireAdmin } from '../middleware/auth.js';
import { assessOrderable, costInrPer1000, MIN_MARKUP_PERCENT } from '../lib/pricingPolicy.js';
import { pricingFloorMode } from '../lib/pricingMode.js';
import { compareSectors } from '../lib/sectorCompare.js';

// Admin-only, read-only pricing health: which active services cannot be sold
// (missing or stale supplier cost, or a selling price below the minimum markup),
// and the recent pricing history. Nothing here changes a price.
const r = Router();
r.use(requireAdmin);

const EVENT_LIMIT = 200;

r.get('/', (req, res) => {
  const db = getDb();
  const now = Date.now();
  const services = db.prepare(
    `SELECT id, name, provider_id, admin_rate, cost_inr, cost_checked_at, status
       FROM services WHERE status=1 ORDER BY name`
  ).all();

  const blocked = [];
  let belowMinimum = 0;
  for (const s of services) {
    const gate = assessOrderable(s, { noProfit: false, now });
    if (gate.ok) continue;
    if (gate.code === 'BELOW_MINIMUM') belowMinimum += 1;
    blocked.push({
      id: s.id,
      name: s.name,
      provider_id: s.provider_id,
      admin_rate: Number(s.admin_rate),
      cost_inr: s.cost_inr === null ? null : Number(s.cost_inr),
      cost_checked_at: s.cost_checked_at === null ? null : Number(s.cost_checked_at),
      code: gate.code,
      reason: gate.reason,
    });
  }

  // Read-only watch list: active services sold below $0.02 per 1000, where rounding or a
  // supplier price slip is most likely. Nothing here changes a price.
  const usdRate = getExchangeRate() || 100;
  const lowThreshold = usdRate * 0.02;
  const veryLow = services
    .filter((s) => Number(s.admin_rate) > 0 && Number(s.admin_rate) < lowThreshold)
    .map((s) => ({
      id: s.id, name: s.name, provider_id: s.provider_id,
      admin_rate: Number(s.admin_rate),
      cost_inr: s.cost_inr === null ? null : Number(s.cost_inr),
      free: false,
    }));
  const free = services.filter((s) => !(Number(s.admin_rate) > 0)).map((s) => ({
    id: s.id, name: s.name, provider_id: s.provider_id, admin_rate: Number(s.admin_rate),
    cost_inr: s.cost_inr === null ? null : Number(s.cost_inr), free: true,
  }));

  const events = db.prepare(
    `SELECT id, created_at, kind, service_id, provider_id, actor, old_cost_inr, new_cost_inr,
            old_sell_inr, new_sell_inr, detail
       FROM pricing_events ORDER BY id DESC LIMIT ?`
  ).all(EVENT_LIMIT);

  return res.json({
    min_markup_percent: MIN_MARKUP_PERCENT,
    // 'observe': existing below-minimum prices are reported, not refused or hidden. 'enforce': they are.
    mode: pricingFloorMode(),
    summary: {
      active_services: services.length,
      blocked: blocked.length,
      below_minimum: belowMinimum,
      cost_missing_or_stale: blocked.length - belowMinimum,
    },
    blocked,
    low_price: [...free, ...veryLow].slice(0, 300),
    events,
  });
});

// GET /api/admin/pricing/compare — cheapest supplier per sector. Read-only.
r.get('/compare', (req, res) => {
  const rows = getDb().prepare(
    `SELECT s.id, s.name, s.provider_id, s.cost_inr, s.admin_rate, s.min, s.max, s.refill, s.quality,
            s.provider_rate, p.currency AS provider_currency,
            c.name AS category, p.name AS provider_name
       FROM services s
       JOIN categories c ON c.id = s.category_id
       JOIN providers p ON p.id = s.provider_id
      WHERE s.status = 1`
  ).all();
  // Use the synced cost when there is one; otherwise estimate it from the supplier rate so a
  // service whose cost has not been refreshed yet is still compared (flagged as estimated).
  const fx = getExchangeRate();
  const prepared = rows.map((row) => {
    const synced = row.cost_inr === null || row.cost_inr === undefined ? null : Number(row.cost_inr);
    if (Number.isFinite(synced) && synced > 0) return { ...row, cost_source: 'synced' };
    const est = costInrPer1000(row.provider_rate, row.provider_currency, fx);
    return est ? { ...row, cost_inr: est, cost_source: 'estimated' } : row;
  });
  return res.json(compareSectors(prepared));
});

export default r;
