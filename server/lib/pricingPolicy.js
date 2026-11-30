// ---------------------------------------------------------------------------
// Pricing policy: the single source of truth for the "never sell at a loss" rule.
//
// Rules (all money in INR; rates are rupees per 1000 units):
//   1. Cost = the supplier's rate converted to INR at sync time (cost_inr).
//      INR suppliers: rate as-is. USD suppliers: rate × exchange_rate.
//      Any other currency has no trusted cost and cannot be ordered.
//   2. Minimum sell rate = cost × (1 + MIN_MARKUP_PERCENT / 100). Every service
//      sells at or above it, whatever the markup setting says.
//   3. A selling rate is derived from cost and markup, then clamped to the minimum.
//      A manual selling rate is kept only while it is at or above the minimum for
//      the CURRENT cost; otherwise it is repriced.
//   4. A cost that was not refreshed recently is not trusted: ordering is paused
//      until the next successful sync (fail closed).
//   5. Order totals are compared in paise using the same rounding as the price,
//      so rounding can never put a sale below the minimum.
//
// Pure functions only (no database access), so every rule is unit-testable.
// ---------------------------------------------------------------------------
import { priceFor, MIN_MARKUP_PERCENT, minSellRateOf } from './money.js';

export { MIN_MARKUP_PERCENT };
export const COST_MAX_AGE_MS = 12 * 60 * 60 * 1000; // a supplier cost older than this blocks ordering
const EPS = 1e-9;

// Supplier rate → INR per 1000. Returns null when no trusted INR cost exists.
export function costInrPer1000(rate, currency, fxRate) {
  const r = Number(rate);
  if (!Number.isFinite(r) || r <= 0) return null;
  const cur = String(currency || '').trim().toUpperCase();
  if (cur === 'INR') return r;
  if (cur === 'USD') {
    const fx = Number(fxRate);
    return Number.isFinite(fx) && fx > 0 ? r * fx : null;
  }
  return null;
}

export const minSellRate = minSellRateOf;

// The selling rate the markup gives for this cost, never below the minimum.
export function derivedSellRate(costInr, markupType, markupValue) {
  const cost = Number(costInr);
  const value = Number(markupValue);
  const raw = markupType === 'fixed' ? cost + value : cost * (1 + value / 100);
  return Math.max(raw, minSellRate(cost));
}

export function isAtOrAboveMinimum(sellRate, costInr) {
  return Number(sellRate) >= minSellRate(costInr) - EPS;
}

// The cost to use for pricing, or null when it is missing or invalid.
export function trustedCost(service) {
  const c = Number(service?.cost_inr);
  return Number.isFinite(c) && c > 0 ? c : null;
}

// A refresh timestamp in the future is not trusted (fail closed). A small
// allowance covers clock skew between writer and reader.
const CLOCK_SKEW_MS = 60 * 1000;
export function isCostFresh(service, now = Date.now()) {
  const checked = Number(service?.cost_checked_at);
  if (!Number.isFinite(checked) || checked <= 0) return false;
  const age = now - checked;
  return age >= -CLOCK_SKEW_MS && age <= COST_MAX_AGE_MS;
}

// Can this service be sold right now? Returns { ok, code, reason }. Pure.
// code is one of: COST_MISSING, COST_STALE, BELOW_MINIMUM, or null when ok.
// enforceFloor=false is 'observe' mode: existing below-minimum prices are not refused or hidden
// (the cost checks still apply). New writes are always checked against the floor elsewhere.
export function assessOrderable(service, { noProfit = false, now = Date.now(), enforceFloor = true } = {}) {
  const cost = trustedCost(service);
  if (cost === null) {
    return { ok: false, code: 'COST_MISSING', reason: 'The supplier price for this service is not known yet.' };
  }
  if (!isCostFresh(service, now)) {
    return { ok: false, code: 'COST_STALE', reason: 'The supplier price has not been refreshed recently.' };
  }
  if (noProfit) return { ok: true, code: null, reason: '' };
  // Selling below the supplier cost is always refused, in every mode (this was already
  // the behaviour on main). Observe mode only relaxes the 35% margin, never this.
  if (Number(service.admin_rate) < cost - EPS) {
    return { ok: false, code: 'BELOW_COST', reason: 'The selling price is below the supplier cost.' };
  }
  if (!enforceFloor) return { ok: true, code: null, reason: '' };
  if (!isAtOrAboveMinimum(service.admin_rate, cost)) {
    return {
      ok: false,
      code: 'BELOW_MINIMUM',
      reason: `The selling price is below the ${MIN_MARKUP_PERCENT}% minimum over the supplier cost.`,
    };
  }
  return { ok: true, code: null, reason: '' };
}

// Smallest acceptable order total for a quantity, in paise. Uses the same rounding
// as every price, so a price at or above the minimum rate always passes.
export function minimumPaise(quantity, costInr) {
  return priceFor(quantity, minSellRate(costInr));
}
