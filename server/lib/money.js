// Finance helpers. All money stored as integer subunits:
//   INR paise (₹1 = 100), USD cents ($1 = 100).
// PRICE / coupon math lives SERVERSIDE ONLY. The client receives computed
// final prices, never provider costs or markup breakdowns.

export const usdToInr = (cents, rate) => Math.ceil(cents * rate);   // paise
export const inrToUsd = (paise, rate) => Math.round(paise / rate);  // cents

export function fmtInr(paise) {
  return '₹' + (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
export function fmtUsd(cents) {
  return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// raw quantity × rate-per-1000. Returns INR **paise** (₹1 = 100) so it matches
// the wallet/ledger storage unit.
export function priceFor(qty, ratePer1000) {
  // Divide by 10 in one step (rate × qty / 1000 × 100) and trim float noise before
  // rounding, so a value that is exactly x.5 paise is not rounded down.
  return Math.round(Number((qty * Number(ratePer1000) / 10).toFixed(6)));
}

// --------------------------------------------------------------------
// Coupon logic. The no-loss clamp is a hard server-side guarantee:
// final price can never fall below provider base cost.
//   base = provider cost for this qty
//   price = pre-coupon sale price for this qty
//   discount requested (percent or fixed) clamped to price - base
// --------------------------------------------------------------------
// Minimum margin over supplier cost. Defined here (not in pricingPolicy) so money.js
// can enforce it without a circular import. pricingPolicy re-exports it.
export const MIN_MARKUP_PERCENT = 35;
export const minSellRateOf = (costInr) => Number(costInr) * (1 + MIN_MARKUP_PERCENT / 100);

// A discount may never take the total below `floor` (paise).
export function clampDiscount(requestedDiscount, price, floor) {
  const maxDiscount = Math.max(0, price - floor);
  // Never negative: a negative "discount" would raise the total instead of lowering it.
  return Math.max(0, Math.min(requestedDiscount, maxDiscount));
}

/**
 * Compute the final price for a service/quantity/coupon combination.
 * Returns { price, discount, final } where final = price - discount, and
 * guarantees final >= base (no-loss).
 * coupon: {type:'percent'|'fixed_inr', value} | null
 */
// True when a normal customer would pay less per 1000 than the supplier charges us.
// Never allowed to reach checkout: such an order is a guaranteed loss.
export function sellsBelowCost(adminRate, providerRate, noProfit = false) {
  if (noProfit) return false;
  const sell = Number(adminRate);
  const cost = Number(providerRate);
  return Number.isFinite(sell) && Number.isFinite(cost) && cost > 0 && sell < cost;
}

export function computePricing({ qty, adminRate, baseRate, noProfit = false, coupon = null }) {
  const sellRate = noProfit ? baseRate : adminRate;
  const base = priceFor(qty, baseRate);
  const price = priceFor(qty, sellRate);
  // Lowest total a customer may pay: the minimum-margin price (cost for no-profit accounts).
  const floor = noProfit ? base : Math.max(base, priceFor(qty, minSellRateOf(baseRate)));
  let discount = 0;
  if (coupon) {
    const requested = coupon.type === 'percent'
      ? Math.round((price * coupon.value) / 100)
      : Math.round(coupon.value); // fixed_inr already paise
    discount = clampDiscount(requested, price, floor);
  }
  return { base, price, discount, final: price - discount, sellRate, noProfit };
}

// Rates are RUPEES per 1000 units and are routinely fractional (₹0.45 per
// 1000 is a normal SMM rate). They must never be rounded to whole rupees:
// Math.round(0.45) === 0 turned valid cheap services into ₹0.00 prices.
// Rates are kept to 8 decimal places. That is enough to keep a genuinely
// tiny positive rate (e.g. ₹0.00004 per 1000) positive in storage — a 4-place
// round turned such a rate into 0 — while still removing float drift. Money
// amounts are rounded to paise only when an order total is computed, in
// priceFor.
export function normalizeRate(rate) {
  return Math.round(Number(rate) * 1e8) / 1e8;
}

// Selling-rate derivation from provider base rate + markup config.
// percent: admin_rate = provider_rate * (1 + pct/100)
// fixed:   admin_rate = provider_rate + markupValue  (rupees per 1000)
export function applyMarkup(providerRate, markupType, markupValue) {
  if (markupType === 'fixed') {
    return normalizeRate(Number(providerRate) + Number(markupValue));
  }
  return normalizeRate(Number(providerRate) * (1 + Number(markupValue) / 100));
}

// Client-facing "price per 1000" in rupees. Must NOT be rounded to a whole
// rupee — see normalizeRate. Display formatting (fmtInr) handles paise.
export function displayRatePer1k(rate) {
  return normalizeRate(rate);
}