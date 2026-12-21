// ---------------------------------------------------------------------------
// Service visibility: one classifier that decides, for every service row,
// exactly one reason it is shown or hidden. The customer catalog and the
// visibility report both use it, so they cannot disagree.
//
// Checks run in this order; the first failing check decides the bucket:
//   1. status = 0                      → hidden_admin            (admin control)
//   2. provider_id has no providers row → hidden_mapping_error   (cannot be routed)
//   3. provider.active != 1            → hidden_other            (orders are only routed to active providers)
//   4. category row exists and is INACTIVE, with no active same-name twin
//                                      → hidden_inactive_category (admin control)
//      (an inactive duplicate with an active same-name twin maps to the twin)
//      (a category row that was DELETED maps to "Uncategorized" and stays visible)
//   5. selling price is zero/invalid or rounds to ₹0.00 at minimum
//                                      → hidden_invalid_price
//   6. otherwise                       → visible
//
// hidden_supplier_unavailable is part of the report taxonomy, but no adapter
// reads a supplier availability/discontinued field, so nothing is assigned to
// it. A service the supplier stops listing is NOT hidden by sync (see
// providerSync.js). It stays as last synced, and the report shows it as visible.
//
// Pure: no database and no express, so every rule is unit-tested.
// ---------------------------------------------------------------------------
import { canonicalizeCategories, categoryNameKey } from './providerSync.js';
import { assessServicePrice } from './servicePrice.js';
import { displayRatePer1k } from './money.js';
import { trustedCost } from './pricingPolicy.js';
import { POPULAR_CATEGORY_ID, POPULAR_LIMIT } from './popularServices.js';

// Synthetic id for active services whose category row was deleted. Display and
// filter key only. Order placement uses the service id, never this.
export const UNCATEGORIZED_ID = 0;

export const VISIBILITY = Object.freeze({
  VISIBLE: 'visible',
  HIDDEN_ADMIN: 'hidden_admin',
  HIDDEN_INACTIVE_CATEGORY: 'hidden_inactive_category',
  HIDDEN_INVALID_PRICE: 'hidden_invalid_price',
  HIDDEN_SUPPLIER_UNAVAILABLE: 'hidden_supplier_unavailable',
  HIDDEN_MAPPING_ERROR: 'hidden_mapping_error',
  HIDDEN_OTHER: 'hidden_other',
});

// Map a service row to the client-safe shape. Never leaks provider_rate,
// admin_rate, markup, base cost or provider_id: only the per-1000 price the
// customer pays.
export function mapClientService(s, noProfit) {
  // No-profit accounts pay the trusted INR supplier cost (never the raw supplier
  // rate, which may be in another currency). Null when that cost is unknown.
  const rate = noProfit ? trustedCost(s) : s.admin_rate;
  return {
    id: s.id,
    category_id: s.category_id,
    provider_service_id: s.provider_service_id,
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
  };
}

export function createVisibilityContext({ categories, allCategories, providers }) {
  const { canonical, canonicalOf } = canonicalizeCategories(categories);
  return {
    canonical,
    canonicalOf,
    allById: new Map(allCategories.map((c) => [c.id, c])),
    activeByName: new Map(canonical.map((c) => [categoryNameKey(c.name), c])),
    providerById: new Map(providers.map((p) => [p.id, p])),
  };
}

// Returns { bucket, categoryId, reason }. categoryId is the canonical active
// category for visible services (0 = Uncategorized) and null when hidden.
export function classifyService(s, ctx, noProfit = false, enforceFloor = true) {
  if (Number(s.status) === 0) {
    return { bucket: VISIBILITY.HIDDEN_ADMIN, categoryId: null, reason: 'Hidden by admin (status 0).' };
  }
  // The automatic health monitor paused or quarantined this service after
  // repeated supplier cancellations. It leaves the catalog until an admin
  // restores it (Admin → Service health).
  if (String(s.health_state || 'live') !== 'live') {
    return { bucket: VISIBILITY.HIDDEN_SUPPLIER_UNAVAILABLE, categoryId: null, reason: 'Paused automatically after supplier cancellations. Waiting for admin review.' };
  }
  const provider = s.provider_id == null ? undefined : ctx.providerById.get(s.provider_id);
  if (!provider) {
    return { bucket: VISIBILITY.HIDDEN_MAPPING_ERROR, categoryId: null, reason: 'Provider row is missing; the service cannot be routed.' };
  }
  if (Number(provider.active) !== 1) {
    return { bucket: VISIBILITY.HIDDEN_OTHER, categoryId: null, reason: 'Provider is paused or inactive; orders are not routed to it.' };
  }

  let categoryId;
  const direct = ctx.canonicalOf.get(s.category_id);
  if (direct) {
    categoryId = direct.id;
  } else {
    const src = ctx.allById.get(s.category_id);
    if (!src) {
      categoryId = UNCATEGORIZED_ID; // deleted category: stays visible
    } else {
      const twin = ctx.activeByName.get(categoryNameKey(src.name));
      if (!twin) {
        return { bucket: VISIBILITY.HIDDEN_INACTIVE_CATEGORY, categoryId: null, reason: `Category "${src.name}" is inactive.` };
      }
      categoryId = twin.id; // inactive duplicate of an active category
    }
  }

  const price = assessServicePrice(s, { noProfit, enforceFloor });
  // Any status that cannot be ordered is hidden: invalid/unorderable prices, and
  // the no-loss gate's blocked (cost missing or stale) and below_minimum statuses.
  // Customers see every service the admin has not hidden on purpose. One that cannot be
  // ordered right now (price invalid, supplier cost missing or stale, below the minimum
  // margin) is still LISTED, marked orderable:false; the order and quote endpoints keep
  // refusing it, so nothing unsafe can be sold.
  const blocked = ['invalid', 'unorderable', 'blocked', 'below_minimum'].includes(price.status);
  return {
    bucket: VISIBILITY.VISIBLE,
    categoryId,
    orderable: !blocked,
    reason: blocked ? price.reason : (price.status === 'review' ? price.reason : ''),
  };
}

/**
 * Classify every service and build the customer catalog from the visible ones.
 * @returns {{ categories: Array<object>, counts: Record<string, number>, uncategorized: number }}
 */
// Services in the Popular list that carry the hot badge (the top by recent orders).
export const HOT_SERVICE_COUNT = 3;

export function buildClientCatalog({ categories, allCategories, services, providers, noProfit = false, enforceFloor = true, popularIds = [], popularLimit = POPULAR_LIMIT }) {
  const ctx = createVisibilityContext({ categories, allCategories, providers });
  const counts = Object.fromEntries(Object.values(VISIBILITY).map((b) => [b, 0]));
  const servicesByCat = new Map(); // canonical id -> mapped services
  const orphanServices = [];
  const visibleById = new Map();   // service id -> mapped service (for the Popular category)

  for (const s of services) {
    const c = classifyService(s, ctx, noProfit, enforceFloor);
    counts[c.bucket]++;
    if (c.bucket !== VISIBILITY.VISIBLE) continue;
    if (c.categoryId === UNCATEGORIZED_ID) {
      const orphan = { ...mapClientService(s, noProfit), category_id: UNCATEGORIZED_ID, source_category_id: s.category_id, orderable: c.orderable !== false };
      orphanServices.push(orphan);
      visibleById.set(s.id, orphan);
      continue;
    }
    const mapped = { ...mapClientService(s, noProfit), category_id: c.categoryId, orderable: c.orderable !== false };
    if (!servicesByCat.has(c.categoryId)) servicesByCat.set(c.categoryId, []);
    servicesByCat.get(c.categoryId).push(mapped);
    visibleById.set(s.id, mapped);
  }

  const byCat = ctx.canonical
    .map((c) => ({ ...c, services: servicesByCat.get(c.id) || [] }))
    .filter((c) => c.services.length > 0);

  // "Uncategorized" appears only when there are real orphaned services.
  if (orphanServices.length > 0) {
    byCat.push({
      id: UNCATEGORIZED_ID,
      name: 'Uncategorized',
      slug: 'uncategorized',
      icon: 'package',
      sort: 0,
      active: 1,
      services: orphanServices,
    });
  }

  // Popular: real recent demand (popularIds is ranked, most popular first). Only
  // services that are visible right now are listed, so nothing unsellable appears.
  // The top few by recent orders are marked hot. The flag is computed on every
  // request, so it follows real demand. Categories holding a hot service are hot too.
  const popular = [];
  for (const id of popularIds) {
    if (popular.length >= popularLimit) break;
    const svc = visibleById.get(Number(id));
    if (svc && svc.orderable !== false) popular.push({ ...svc, popular: true, hot: popular.length < HOT_SERVICE_COUNT });
  }
  const hotIds = new Set(popular.filter((p) => p.hot).map((p) => p.id));
  for (const c of byCat) {
    c.services = c.services.map((svc) => (hotIds.has(svc.id) ? { ...svc, hot: true } : svc));
    c.hot = c.services.some((svc) => svc.hot);
  }
  if (popular.length > 0) {
    byCat.unshift({
      id: POPULAR_CATEGORY_ID,
      name: 'Popular',
      slug: 'popular',
      icon: 'package',
      sort: -1,
      active: 1,
      popular: true,
      hot: true,
      services: popular,
    });
  }

  return { categories: byCat, counts, uncategorized: orphanServices.length };
}
