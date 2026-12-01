import { Router } from 'express';
import { getDb, getExchangeRate } from '../db.js';
import { requireAdmin } from '../middleware/auth.js';
import { MIN_MARKUP_PERCENT } from '../lib/money.js';
import { costInrPer1000, derivedSellRate, isAtOrAboveMinimum } from '../lib/pricingPolicy.js';
import { recordPricingEvent } from '../lib/providerSync.js';
import { validateGlobalMarkup, applyGlobalMarkup } from '../lib/globalMarkup.js';
import { canonicalizeCategories } from '../lib/providerSync.js';
import { assessServicePrice } from '../lib/servicePrice.js';
import { logSecurity } from '../middleware/auth.js';
import { ah, sendErr } from './_helpers.js';

const r = Router();
r.use(requireAdmin);

function svcCell(s) {
  // Admin panel legitimately needs provider_rate/markup (it owns the panel).
  return {
    id: s.id, category_id: s.category_id, provider_id: s.provider_id,
    provider_service_id: s.provider_service_id, name: s.name, description: s.description,
    speed_hint: s.speed_hint, type: s.type, min: s.min, max: s.max, quality: s.quality,
    provider_rate: s.provider_rate, admin_rate: s.admin_rate,
    markup_type: s.markup_type, markup_value: s.markup_value,
    refill: Number(s.refill), cancel: Number(s.cancel),
    status: s.status, category_name: s.category_name, provider_name: s.provider_name,
  };
}

// GET /api/admin/services — full catalog (admin sees costs, client never does).
r.get('/', (req, res) => {
  const db = getDb();
  const rows = db.prepare(
    `SELECT s.*, c.name AS category_name, p.name AS provider_name
     FROM services s
     JOIN categories c ON c.id = s.category_id
     JOIN providers p ON p.id = s.provider_id
     ORDER BY c.sort, s.name`
  ).all();
  // After the canonical-category sync fix, legacy per-service category
  // rows (old "srvc-*" slugs) can remain in the table with no services.
  // Hide empty categories from the create-form dropdown — read-only
  // filtering, nothing is deleted. Duplicate rows that share a
  // normalized name are merged to ONE canonical entry so the dropdown
  // never shows the same category twice.
  const rawCats = db.prepare(
    `SELECT c.* FROM categories c
     WHERE EXISTS (SELECT 1 FROM services s WHERE s.category_id = c.id)
     ORDER BY c.sort`
  ).all();
  const cats = canonicalizeCategories(rawCats).canonical;
  // Price review flags for the admin panel only: a service whose selling price
  // is zero/missing (invalid), rounds to ₹0.00 at its minimum (unorderable), or
  // is unusually low (review) is labelled here. Nothing is changed or deleted.
  const services = rows.map((row) => {
    const flag = assessServicePrice(row, { noProfit: false });
    return { ...svcCell(row), price_status: flag.status, price_reason: flag.reason };
  });
  return res.json({ services, categories: cats });
});

// ---- pricing helpers (every write path uses these) -------------------------
const MIN_MARKUP_MSG = `Markup must be at least ${MIN_MARKUP_PERCENT}%. Every service must sell at least ${MIN_MARKUP_PERCENT}% above its supplier cost.`;

// Resolves the supplier's INR cost (per 1000) for a provider, or returns an error message.
function costForProvider(provider, providerRate) {
  const cost = costInrPer1000(providerRate, provider.currency ?? 'INR', getExchangeRate());
  if (cost === null) {
    return { error: `Supplier currency "${provider.currency}" is not supported for pricing. Set the provider currency to INR or USD.` };
  }
  return { cost };
}

// POST /api/admin/services — create a service. Its price is never below the minimum.
r.post('/', (req, res) => {
  const body = req.body || {};
  const name = String(body.name || '').trim();
  const providerId = Number(body.provider_id);
  const categoryId = Number(body.category_id);
  const providerRate = Number(body.provider_rate);
  if (!name || !providerId || !categoryId || !Number.isFinite(providerRate)) {
    return sendErr(res, 400, 'name, category_id, provider_id and provider_rate are required.');
  }
  if (providerRate <= 0) {
    return sendErr(res, 400, 'provider_rate must be a positive number.');
  }
  const db = getDb();
  const p = db.prepare('SELECT id, currency FROM providers WHERE id=?').get(providerId);
  const c = db.prepare('SELECT id FROM categories WHERE id=?').get(categoryId);
  if (!p || !c) return sendErr(res, 400, 'Invalid provider or category.');
  const minVal = Number(body.min ?? 1);
  const maxVal = Number(body.max ?? 999999);
  if (!Number.isFinite(minVal) || minVal < 1 || !Number.isFinite(maxVal) || maxVal <= 0) {
    return sendErr(res, 400, 'min must be at least 1 and max must be a valid positive number.');
  }
  const markupType = body.markup_type === 'fixed' ? 'fixed' : 'percent';
  const rawMarkup = body.markup_value;
  const markupValue = rawMarkup === undefined || rawMarkup === null || String(rawMarkup).trim() === ''
    ? (markupType === 'percent' ? MIN_MARKUP_PERCENT : 0)
    : Number(rawMarkup);
  if (!Number.isFinite(markupValue) || markupValue < 0) return sendErr(res, 400, 'Invalid markup value.');
  if (markupType === 'percent' && markupValue < MIN_MARKUP_PERCENT) return sendErr(res, 400, MIN_MARKUP_MSG);
  const { cost, error } = costForProvider(p, providerRate);
  if (error) return sendErr(res, 400, error);
  const adminRate = derivedSellRate(cost, markupType, markupValue);
  const quality = String(body.quality || '').trim() || null;
  const now = Date.now();
  db.exec('BEGIN');
  try {
    const info = db.prepare(
      `INSERT INTO services (category_id, provider_id, provider_service_id, name, description, speed_hint,
         type, min, max, provider_rate, cost_inr, cost_checked_at, admin_rate, quality, markup_type, markup_value,
         refill, cancel, status, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      categoryId, providerId, body.provider_service_id || null, name, body.description || null,
      body.speed_hint || null, body.type || 'Default', minVal, maxVal,
      providerRate, cost, now, adminRate, quality, markupType, markupValue,
      Number(body.refill) ? 1 : 0, Number(body.cancel) ? 1 : 0, body.status === 0 ? 0 : 1, now
    );
    const id = Number(info.lastInsertRowid);
    recordPricingEvent(db, {
      kind: 'new_service', service_id: id, provider_id: providerId, actor: req.user.email,
      new_cost_inr: cost, new_sell_inr: adminRate, detail: 'service created by admin',
    }, now);
    db.exec('COMMIT');
    logSecurity(req.user.id, req.user.email, 'create_service', 'admin');
    return res.status(201).json({ id, admin_rate: adminRate });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* none open */ }
    throw e;
  }
});

// PATCH /api/admin/services/:id — edit a service. A manual sell price must be at or
// above the minimum over the current cost; a markup below the minimum is refused.
r.patch('/:id', (req, res) => {
  const db = getDb();
  const s = db.prepare('SELECT * FROM services WHERE id=?').get(req.params.id);
  if (!s) return sendErr(res, 404, 'Service not found.');
  const body = req.body || {};
  const providerId = Number(body.provider_id ?? s.provider_id);
  const provider = db.prepare('SELECT id, currency FROM providers WHERE id=?').get(providerId);
  if (!provider) return sendErr(res, 400, 'Invalid provider.');

  const providerRate = Number(body.provider_rate ?? s.provider_rate);
  if (!Number.isFinite(providerRate) || providerRate <= 0) {
    return sendErr(res, 400, 'provider_rate must be a positive number.');
  }
  const markupType = body.markup_type || s.markup_type;
  // A blank markup keeps the stored value (it never silently becomes 0%).
  const rawMarkup = body.markup_value;
  const markupValue = rawMarkup === undefined || rawMarkup === null || String(rawMarkup).trim() === ''
    ? Number(s.markup_value)
    : Number(rawMarkup);
  if (!Number.isFinite(markupValue) || markupValue < 0) return sendErr(res, 400, 'Invalid markup value.');
  if (markupType === 'percent' && markupValue < MIN_MARKUP_PERCENT) return sendErr(res, 400, MIN_MARKUP_MSG);
  const { cost, error } = costForProvider(provider, providerRate);
  if (error) return sendErr(res, 400, error);

  const overrideRate = Number.isFinite(Number(body.admin_rate)) ? Number(body.admin_rate) : null;
  if (overrideRate != null && overrideRate <= 0) {
    return sendErr(res, 400, 'admin_rate must be a positive number.');
  }
  if (overrideRate != null && !isAtOrAboveMinimum(overrideRate, cost)) {
    return sendErr(res, 400, `Sell price is below the ${MIN_MARKUP_PERCENT}% minimum over the supplier cost. Raise it, or leave it blank to use the markup.`);
  }
  const adminRate = overrideRate != null ? overrideRate : derivedSellRate(cost, markupType, markupValue);

  const quality = body.quality === undefined ? s.quality : (String(body.quality).trim() || null);
  const newMin = body.min === undefined ? s.min : Number(body.min);
  const newMax = body.max === undefined ? s.max : Number(body.max);
  if (!Number.isFinite(newMin) || newMin < 1 || !Number.isFinite(newMax) || newMax <= 0) {
    return sendErr(res, 400, 'min must be at least 1 and max must be a valid positive number.');
  }
  if (body.category_id !== undefined) {
    const newCatId = Number(body.category_id);
    const catRow = db.prepare('SELECT id FROM categories WHERE id=?').get(newCatId);
    if (!Number.isFinite(newCatId) || !catRow) {
      return sendErr(res, 400, 'Invalid category_id — select an existing category.');
    }
  }

  const now = Date.now();
  db.exec('BEGIN');
  try {
    db.prepare(
      `UPDATE services SET name=?, description=?, speed_hint=?, type=?, min=?, max=?,
        provider_rate=?, cost_inr=?, admin_rate=?, quality=?, markup_type=?, markup_value=?, refill=?, cancel=?, status=?,
        category_id=?, provider_id=?, provider_service_id=? WHERE id=?`
    ).run(
      String(body.name ?? s.name), body.description ?? s.description, body.speed_hint ?? s.speed_hint,
      body.type ?? s.type, newMin, newMax,
      providerRate, cost, adminRate, quality, markupType, markupValue,
      body.refill === undefined ? s.refill : (Number(body.refill) ? 1 : 0),
      body.cancel === undefined ? s.cancel : (Number(body.cancel) ? 1 : 0),
      body.status === undefined ? s.status : Number(body.status),
      Number(body.category_id ?? s.category_id), providerId,
      body.provider_service_id ?? s.provider_service_id, s.id
    );
    if (Math.abs(Number(s.admin_rate) - adminRate) > 1e-9 || Math.abs(Number(s.cost_inr ?? NaN) - cost) > 1e-9) {
      recordPricingEvent(db, {
        kind: 'admin_edit', service_id: s.id, provider_id: providerId, actor: req.user.email,
        old_cost_inr: s.cost_inr ?? null, new_cost_inr: cost,
        old_sell_inr: Number(s.admin_rate), new_sell_inr: adminRate,
        detail: overrideRate != null ? 'manual sell price' : `${markupValue}${markupType === 'fixed' ? ' fixed' : '%'} markup`,
      }, now);
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* none open */ }
    throw e;
  }
  logSecurity(req.user.id, req.user.email, 'edit_service', 'admin');
  const updated = db.prepare('SELECT * FROM services WHERE id=?').get(s.id);
  return res.json({ service: svcCell(updated) });
});

// POST /api/admin/markup/global — set global markup across ALL services
// { markup_type, markup_value }
// The setting and every service row change in one transaction (see
// server/lib/globalMarkup.js). Invalid input is refused before any write.
r.post('/markup/global', ah(async (req, res) => {
  const check = validateGlobalMarkup(req.body || {});
  if (!check.ok) return sendErr(res, 400, check.message);
  // The admin's email goes into pricing_events, so bulk repricing is attributed to a person.
  const out = applyGlobalMarkup(getDb(), { ...check, actor: req.user.email });
  logSecurity(req.user.id, req.user.email, 'global_markup', 'admin');
  return res.json({ updated: out.updated, markup_type: out.markup_type, markup_value: out.markup_value });
}));

// POST /api/admin/services/:id/sync — re-pull from provider (replaces catalog).
r.post('/:id/sync', ah(async (req, res) => {
  const db = getDb();
  const s = db.prepare('SELECT * FROM services WHERE id=?').get(req.params.id);
  if (!s) return sendErr(res, 404, 'Service not found.');
  const p = db.prepare('SELECT * FROM providers WHERE id=?').get(s.provider_id);
  if (!p) return sendErr(res, 404, 'Provider not found.');
  const { createAdapter } = await import('../lib/provider.js');
  try {
    const adapter = createAdapter(p.adapter, p);
    const list = await adapter.listServices();
    return res.json({ services: list, count: list.length });
  } catch (e) {
    return sendErr(res, 502, `Provider sync failed: ${e.message}`);
  }
}));

export default r;