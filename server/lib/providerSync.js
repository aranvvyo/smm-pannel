import { applyMarkup } from './money.js';
import { costInrPer1000, derivedSellRate, isAtOrAboveMinimum } from './pricingPolicy.js';

// A single sync may not move a cost by more than this factor. Larger jumps are almost
// always a currency or units mistake, so the row is kept at its last trusted cost.
export const MAX_COST_JUMP_FACTOR = 5;

// ---------------------------------------------------------------------------
// Service sync from a provider. This is the ONLY path that populates the
// services table from upstream data; every call is idempotent (the unique
// index idx_services_prov_svc guarantees no duplicate rows).
//
// CATEGORIES: one canonical row per provider category NAME. The slug is
// derived from the normalized name (case + whitespace folded), so every
// service that shares a category name shares ONE category row. The
// upstream "category" field is a label, not a per-service key. (An older
// version derived the slug from the upstream service id, which created
// one category row per service — the "duplicate categories" incident.)
//
// Markup rule (Task 9, strictly enforced):
//   1. If the service row ALREADY EXISTS in the DB → keep the admin-set
//      per-service markup (provider re-syncs never clobber an admin override).
//   2. If the row is NEW → apply the provider markup if set, otherwise the
//      global setting. This is the "per-provider/per-service/global" priority.
//   3. Provider base cost (provider_rate) is ALWAYS refreshed from upstream —
//      the owner must see live supplier pricing.
// ---------------------------------------------------------------------------

/**
 * Canonical display name for a provider category.
 * Trims leading/trailing whitespace and collapses repeated internal
 * whitespace to a single space. The display name itself is preserved
 * verbatim (case is NOT folded here) so the UI stays readable.
 * @param {string} name  raw provider category label
 * @returns {string} normalized display name, e.g. "Instagram Followers"
 */
export function normalizeCategoryName(name) {
  return String(name ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Case-insensitive comparison key used ONLY to detect duplicate
 * category rows that share the same logical name. Never used as a
 * display value. Null/empty/malformed input folds to '' so it can
 * never collide with a real category.
 * @param {string} name
 * @returns {string} lowercase normalized key
 */
export function categoryNameKey(name) {
  const n = normalizeCategoryName(name);
  return n ? n.toLowerCase() : '';
}

/**
 * Canonical category slug for a provider category name.
 * Case and spacing are formatting noise, but meaningful text —
 * including emoji markers some suppliers use — keeps categories
 * distinct. A deterministic hash of the normalized name prevents
 * long names from colliding after truncation.
 * @param {string} name  raw provider category label
 * @returns {string} slug, e.g. "cat-instagram-followers-9f3ab12c"
 */
export function categoryKey(name) {
  const normKey = normalizeCategoryName(name).toLowerCase() || 'services';
  const slug = normKey
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'services';
  let h = 5381;
  for (let i = 0; i < normKey.length; i++) h = ((h << 5) + h + normKey.charCodeAt(i)) >>> 0;
  return `cat-${slug}-${h.toString(16).padStart(8, '0')}`;
}

/**
 * Resolve a list of category rows to ONE canonical row per logical
 * (normalized-name) category, so duplicate rows that share a name —
 * e.g. a legacy `srvc-*` row and a canonical `cat-*` row — are
 * merged under a single entry and their services are never split
 * across duplicate dropdown labels.
 *
 * Canonical preference within a group: the canonical `cat-*` slug
 * first, then the lowest id (oldest row, so existing service
 * references and ids are preserved). Genuinely different names
 * (different normalized keys) are NEVER merged.
 *
 * @param {Array<{id:number, name:string, slug?:string}>} cats
 * @returns {{ canonical: Array, canonicalOf: Map<number, object> }}
 *   `canonical` — the deduped category list (one per logical name).
 *   `canonicalOf` — maps EVERY original category id -> its canonical row.
 */
export function canonicalizeCategories(cats) {
  const groups = new Map(); // normalized-name key -> [category rows]
  for (const c of cats) {
    const key = categoryNameKey(c.name);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  const canonicalOf = new Map();
  const canonical = [];
  for (const group of groups.values()) {
    const winner = group.slice().sort((a, b) => {
      const ac = String(a.slug || '').startsWith('cat-') ? 0 : 1;
      const bc = String(b.slug || '').startsWith('cat-') ? 0 : 1;
      if (ac !== bc) return ac - bc; // canonical cat-* slug wins
      return (a.id ?? 0) - (b.id ?? 0); // then oldest row
    })[0];
    canonical.push(winner);
    for (const c of group) canonicalOf.set(c.id, winner);
  }
  return { canonical, canonicalOf };
}

/**
 * Pure helper: pick the markup to use for a brand-new service.
 * @param {{markup_type, markup_value}} provider  provider row
 * @param {{type, value}} globalMarkup            global settings
 * @returns {{type, value}}
 */
export function markupFor(provider, globalMarkup) {
  if (provider.markup_type && Number(provider.markup_value) > 0) {
    return { type: provider.markup_type, value: Number(provider.markup_value) };
  }
  return { type: globalMarkup?.type || 'percent', value: Number(globalMarkup?.value ?? 35) };
}

// One catalog sync at a time per process. Shared by the hourly timer and the
// admin "Sync Services" button, so two runs can never fetch and write at once.
// Writes are synchronous, so the lock only has to cover the upstream fetch
// and the write as one unit.
let syncInFlight = false;
export function tryAcquireSyncLock() {
  if (syncInFlight) return false;
  syncInFlight = true;
  return true;
}
export function releaseSyncLock() {
  syncInFlight = false;
}

const RATE_EPSILON = 1e-6;

/**
 * Decide the selling rate (admin_rate) for one service during a sync. Costs are
 * already in INR per 1000 (see pricingPolicy.costInrPer1000).
 *
 *   • a new service is priced at cost + markup, never below the 35% minimum;
 *   • a stored rate that equals what the markup gives for the PREVIOUS cost is
 *     DERIVED: it is repriced for the new cost;
 *   • any other stored rate is a MANUAL override: it is kept only while it is at or
 *     above the minimum for the NEW cost. If the cost rose above it, it is repriced,
 *     so a loss-making price is never retained.
 *
 * @param {object|null} existing  stored row {provider_rate, cost_inr, admin_rate, markup_type, markup_value} or null
 * @param {number} newCostInr  positive supplier cost, INR per 1000 (already validated)
 * @param {{type:string,value:number}|null} fallbackMarkup
 * @returns {{adminRate:number, markupType:string, markupValue:number, action:'new'|'repriced'|'override'}}
 */
export function resolveSyncedAdminRate(existing, newCostInr, fallbackMarkup, enforceFloor = true) {
  if (!existing) {
    const type = fallbackMarkup?.type || 'percent';
    const value = Number(fallbackMarkup?.value ?? 35);
    return { adminRate: derivedSellRate(newCostInr, type, value), markupType: type, markupValue: value, action: 'new' };
  }
  const markupType = existing.markup_type || 'percent';
  const markupValue = Number(existing.markup_value ?? 0);
  const oldCost = Number(existing.cost_inr ?? existing.provider_rate);
  const stored = Number(existing.admin_rate);
  // Observe mode: an unchanged supplier cost never reprices. Existing prices stay as they are;
  // only a supplier cost change reprices (see the floor-mode note in pricingMode.js).
  if (!enforceFloor && Number.isFinite(oldCost) && oldCost > 0 && Math.abs(oldCost - newCostInr) <= RATE_EPSILON
      && Number.isFinite(stored) && stored > 0) {
    return { adminRate: stored, markupType, markupValue, action: 'unchanged' };
  }
  const derivedOld = Number.isFinite(oldCost) && oldCost > 0 ? derivedSellRate(oldCost, markupType, markupValue) : NaN;
  const isOverride = !Number.isFinite(derivedOld) || !Number.isFinite(stored) || Math.abs(stored - derivedOld) > RATE_EPSILON;
  if (isOverride && Number.isFinite(stored) && stored > 0 && isAtOrAboveMinimum(stored, newCostInr)) {
    return { adminRate: stored, markupType, markupValue, action: 'override' };
  }
  return {
    adminRate: derivedSellRate(newCostInr, markupType, markupValue),
    markupType,
    markupValue,
    action: 'repriced',
  };
}

// Append-only log of every price decision. Used by the admin dashboard and audits.
export function recordPricingEvent(db, ev, now = Date.now()) {
  db.prepare(
    `INSERT INTO pricing_events (created_at, kind, service_id, provider_id, actor, old_cost_inr, new_cost_inr,
       old_sell_inr, new_sell_inr, detail)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run(
    now, ev.kind, ev.service_id ?? null, ev.provider_id ?? null, ev.actor ?? 'sync',
    ev.old_cost_inr ?? null, ev.new_cost_inr ?? null, ev.old_sell_inr ?? null, ev.new_sell_inr ?? null,
    ev.detail ?? null
  );
}

/**
 * Upsert a batch of services from a provider into the catalog, in ONE transaction:
 * a crash or error mid-sync leaves no half-updated prices.
 *   • the supplier rate is converted to INR (provider currency; see costInrPer1000);
 *   • a supplier cost that cannot be converted, or that jumps implausibly, is not written;
 *   • every refreshed service gets cost_checked_at = now (ordering is paused when stale).
 */
export function syncProviderServices(db, { provider, list, globalMarkup, fxRate, enforceFloor = true }) {
  const catSql = 'INSERT INTO categories (name, slug, icon, sort, active) VALUES (?,?,?,0,1) ON CONFLICT(slug) DO NOTHING';
  const catGet = db.prepare('SELECT id FROM categories WHERE slug=?');
  const existing = db.prepare(
    `SELECT provider_service_id, id, provider_rate, cost_inr, markup_type, markup_value, admin_rate
       FROM services WHERE provider_id=?`
  ).all(provider.id);
  const existsMap = new Map(existing.map((s) => [s.provider_service_id, s]));
  const upsertNew = db.prepare(
    `INSERT INTO services (category_id, provider_id, provider_service_id, name, description, speed_hint,
       type, min, max, provider_rate, cost_inr, cost_checked_at, admin_rate, markup_type, markup_value,
       refill, cancel, status, quality, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)
      ON CONFLICT(provider_id, provider_service_id) DO UPDATE SET
        category_id=excluded.category_id,
        provider_rate=excluded.provider_rate, cost_inr=excluded.cost_inr,
        cost_checked_at=excluded.cost_checked_at, admin_rate=excluded.admin_rate,
        markup_type=excluded.markup_type, markup_value=excluded.markup_value,
        min=excluded.min, max=excluded.max,
        name=excluded.name, description=excluded.description, type=excluded.type,
        refill=excluded.refill, cancel=excluded.cancel,
        speed_hint=excluded.speed_hint, quality=excluded.quality`
  );
  const serviceIdOf = db.prepare('SELECT id FROM services WHERE provider_id=? AND provider_service_id=?');
  const now = Date.now();
  const currency = provider.currency ?? 'INR';
  const fallbackMarkup = markupFor(provider, globalMarkup);
  let added = 0;
  let updated = 0;
  let skipped = 0;
  let repriced = 0;
  let overrides = 0;
  let invalidPrice = 0;
  let costBlocked = 0;
  const priceChanges = [];

  db.exec('BEGIN');
  try {
    for (const s of list) {
      // Defensive: a provider entry without a service id, a name or a numeric rate is
      // malformed upstream data: skip it rather than create a junk row or wipe a good one.
      const serviceId = String(s?.service ?? '').trim();
      const name = String(s?.name ?? '').trim();
      const rate = Number(s?.rate);
      if (!serviceId || !name || !Number.isFinite(rate)) { skipped++; continue; }
      // A zero or negative supplier price is never written.
      if (rate <= 0) { skipped++; invalidPrice++; continue; }

      const cost = costInrPer1000(rate, currency, fxRate);
      if (cost === null) { skipped++; invalidPrice++; continue; }

      const exists = existsMap.get(serviceId);
      const oldCost = exists ? Number(exists.cost_inr ?? exists.provider_rate) : NaN;
      if (exists && Number.isFinite(oldCost) && oldCost > 0) {
        const factor = cost / oldCost;
        if (factor > MAX_COST_JUMP_FACTOR || factor < 1 / MAX_COST_JUMP_FACTOR) {
          skipped++; costBlocked++;
          recordPricingEvent(db, {
            kind: 'cost_jump_blocked', service_id: exists.id, provider_id: provider.id,
            old_cost_inr: oldCost, new_cost_inr: cost,
            detail: `supplier cost changed ${factor.toFixed(2)}× in one sync; kept the last trusted cost`,
          }, now);
          continue;
        }
      }

      // Canonical category: the slug is derived from the provider's category NAME.
      const categoryName = String(s.category ?? '').trim() || 'Services';
      const slug = categoryKey(categoryName);
      db.prepare(catSql).run(categoryName, slug, 'package');
      const catRow = catGet.get(slug);
      if (!catRow) { skipped++; continue; }
      const catId = catRow.id;

      const min = Math.floor(Number(s.min));
      const max = Math.floor(Number(s.max));
      const price = resolveSyncedAdminRate(exists || null, cost, fallbackMarkup, enforceFloor);
      if (!(Number.isFinite(price.adminRate) && price.adminRate > 0)) { skipped++; invalidPrice++; continue; }
      if (!exists) added++; else updated++;
      if (price.action === 'repriced') repriced++;
      if (price.action === 'override') overrides++;

      const oldSell = exists ? Number(exists.admin_rate) : NaN;
      const sellChanged = !exists || Math.abs(oldSell - price.adminRate) > RATE_EPSILON;
      const costChanged = !exists || !Number.isFinite(oldCost) || Math.abs(oldCost - cost) > RATE_EPSILON;
      if (exists && (costChanged || sellChanged)) {
        priceChanges.push({
          provider_service_id: serviceId,
          name,
          provider_rate_from: Number(exists.provider_rate),
          provider_rate_to: rate,
          selling_rate_from: oldSell,
          selling_rate_to: price.adminRate,
          action: price.action,
        });
      }

      const speedHint = s.avg ?? s.speed ?? null;
      const quality = s.quality ?? null;
      upsertNew.run(
        catId, provider.id, serviceId, name,
        s.description ?? null,
        speedHint === undefined || speedHint === null ? null : String(speedHint).slice(0, 80),
        s.type || 'Default',
        Number.isFinite(min) && min >= 0 ? min : 1,
        Number.isFinite(max) && max > 0 ? max : 999999,
        rate, cost, now, price.adminRate,
        price.markupType,
        price.markupValue,
        Number(s.refill === true || s.refill === 1 || s.refill === '1' || s.refill === 'true'),
        Number(s.cancel === true || s.cancel === 1 || s.cancel === '1' || s.cancel === 'true'),
        quality === undefined || quality === null ? null : String(quality).slice(0, 80),
        now
      );
      if (sellChanged || costChanged) {
        const row = serviceIdOf.get(provider.id, serviceId);
        recordPricingEvent(db, {
          kind: price.action === 'override' ? 'override_kept' : (exists ? 'repriced' : 'new_service'),
          service_id: row?.id ?? null, provider_id: provider.id,
          old_cost_inr: exists ? oldCost : null, new_cost_inr: cost,
          old_sell_inr: exists ? oldSell : null, new_sell_inr: price.adminRate,
          detail: price.action === 'repriced' && price.adminRate > derivedSellRate(cost, price.markupType, price.markupValue) - RATE_EPSILON
            ? `repriced for supplier cost; ${price.markupValue}${price.markupType === 'fixed' ? ' fixed' : '%'} markup`
            : (price.action === 'override' ? 'manual price kept (still above the minimum)' : null),
        }, now);
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* none open */ }
    throw e;
  }
  return {
    pulled: list.length, added, updated, skipped,
    repriced, overrides, invalidPrice, costBlocked, priceChanges,
  };
}
