import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAdmin } from '../middleware/auth.js';
import { assessOrderable, MIN_MARKUP_PERCENT } from '../lib/pricingPolicy.js';
import { pricingFloorMode } from '../lib/pricingMode.js';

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
    events,
  });
});

export default r;
