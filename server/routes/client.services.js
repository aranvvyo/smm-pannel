import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { displayRatePer1k } from '../lib/money.js';
import { trustedCost } from '../lib/pricingPolicy.js';
import { floorEnforced } from '../lib/pricingMode.js';
import { buildClientCatalog } from '../lib/clientCatalog.js';
import { popularServiceIds } from '../lib/popularServices.js';
import { sendErr } from './_helpers.js';

const r = Router();

// GET /api/services — categories + active services with client-safe pricing.
// NEVER leaks provider_rate / admin_rate / markup / base cost. When NO real
// provider is configured the panel reports provider_configured=false and an
// empty catalog (the client shows "Provider not configured", never a fake).
// Grouping and visibility rules live in lib/clientCatalog.js.
r.get('/', requireAuth, (req, res) => {
  const db = getDb();
  const noProfit = req.user.no_profit === 1;
  const providerConfigured = db.prepare('SELECT COUNT(*) c FROM providers WHERE active=1').get().c > 0;
  const cats = db.prepare('SELECT id, name, slug, icon FROM categories WHERE active=1 ORDER BY sort').all();
  // Every category row (active or not), so a deleted category (orphan →
  // Uncategorized) can be told apart from an inactive one (hidden with it).
  const allCategories = db.prepare('SELECT id, name FROM categories').all();
  const providers = db.prepare('SELECT id, active FROM providers').all();
  const svcs = db.prepare(
    // provider_service_id is what customers search and see (#1234); refill and
    // cancel must be selected or the client sees NaN for them; provider_id is
    // needed for the provider-status rule (never sent to the client).
    `SELECT id, category_id, provider_id, provider_service_id, name, description, speed_hint, type, quality, min, max,
       provider_rate, admin_rate, cost_inr, cost_checked_at, refill, cancel, status, health_state
     FROM services WHERE status=1 ORDER BY name`
  ).all();

  const { categories } = buildClientCatalog({
    categories: cats, allCategories, services: svcs, providers, noProfit, enforceFloor: floorEnforced(),
    popularIds: popularServiceIds(db),
  });
  return res.json({ categories, no_profit: noProfit, provider_configured: providerConfigured });
});

// GET /api/services/:id
r.get('/:id', requireAuth, (req, res) => {
  const db = getDb();
  // LEFT JOIN so an active service whose category row was deleted
  // still resolves (category_name falls back to "Uncategorized")
  // instead of returning a misleading 404.
  const s = db.prepare(
    `SELECT s.*, c.name AS category_name FROM services s
     LEFT JOIN categories c ON c.id = s.category_id WHERE s.id=? AND s.status=1`
  ).get(req.params.id);
  if (!s) return sendErr(res, 404, 'Service not found.');
  const noProfit = req.user.no_profit === 1;
  // Same rules as the catalog list (lib/clientCatalog.js): an unroutable or
  // paused-provider service, or one with an invalid price, is not orderable.
  const providers = db.prepare('SELECT id, active FROM providers').all();
  const cats = db.prepare('SELECT id, name, slug, icon FROM categories WHERE active=1').all();
  const allCategories = db.prepare('SELECT id, name FROM categories').all();
  const { categories } = buildClientCatalog({ categories: cats, allCategories, services: [s], providers, noProfit, enforceFloor: floorEnforced() });
  if (!categories.some((c) => c.services.some((x) => x.id === s.id))) return sendErr(res, 404, 'Service not found.');
  const rate = noProfit ? trustedCost(s) : s.admin_rate;
  return res.json({
    id: s.id,
    category_id: s.category_id,
    provider_service_id: s.provider_service_id,
    category: s.category_name || 'Uncategorized',
    name: s.name,
    description: s.description,
    speed_hint: s.speed_hint,
    type: s.type,
    quality: s.quality,
    min: s.min,
    max: s.max,
    refill: Number(s.refill),
    cancel: Number(s.cancel),
    price_per_1k: displayRatePer1k(rate),
  });
});

export default r;
