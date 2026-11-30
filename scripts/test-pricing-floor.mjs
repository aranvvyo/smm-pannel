// Pricing floor tests: the no-loss rule must hold for every selling path.
// Pure-function coverage (no database): cost conversion, minimum markup, the
// orderable gate, rounding, coupon clamping, and customer visibility.
// Run: node --import ./scripts/support/register-dotenv-stub.mjs scripts/test-pricing-floor.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const money = await import(path.join(ROOT, 'server', 'lib', 'money.js'));
const policy = await import(path.join(ROOT, 'server', 'lib', 'pricingPolicy.js'));
const servicePrice = await import(path.join(ROOT, 'server', 'lib', 'servicePrice.js'));

let passed = 0;
let failed = 0;
function check(name, fn) {
  try { fn(); passed += 1; console.log(`  ok   ${name}`); }
  catch (e) { failed += 1; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const HOUR = 60 * 60 * 1000;
// A fully valid service: cost ₹10 per 1000, selling at exactly the minimum (₹13.50).
const good = (over = {}) => ({
  min: 10, max: 1000, provider_rate: 10, admin_rate: 13.5,
  cost_inr: 10, cost_checked_at: NOW - HOUR, status: 1, ...over,
});

console.log('\ncost conversion');
check('INR supplier rate is used as-is', () => assert.equal(policy.costInrPer1000(10, 'INR', null), 10));
check('USD supplier rate is converted with the exchange rate', () => {
  assert.ok(Math.abs(policy.costInrPer1000(0.5, 'USD', 83) - 41.5) < 1e-9);
});
check('USD without a usable exchange rate has no trusted cost', () => {
  assert.equal(policy.costInrPer1000(0.5, 'USD', null), null);
  assert.equal(policy.costInrPer1000(0.5, 'USD', 0), null);
});
check('unknown currency has no trusted cost', () => assert.equal(policy.costInrPer1000(1, 'EUR', 90), null));
check('zero, negative or non-numeric rate has no trusted cost', () => {
  assert.equal(policy.costInrPer1000(0, 'INR', null), null);
  assert.equal(policy.costInrPer1000(-3, 'INR', null), null);
  assert.equal(policy.costInrPer1000('abc', 'INR', null), null);
});
check('trustedCost rejects missing and invalid values', () => {
  assert.equal(policy.trustedCost({ cost_inr: null }), null);
  assert.equal(policy.trustedCost({ cost_inr: 0 }), null);
  assert.equal(policy.trustedCost({}), null);
  assert.equal(policy.trustedCost({ cost_inr: 10 }), 10);
});

console.log('\nminimum markup');
check('minimum markup is 35 percent', () => assert.equal(policy.MIN_MARKUP_PERCENT, 35));
check('minimum sell rate is cost x 1.35', () => assert.ok(Math.abs(policy.minSellRate(10) - 13.5) < 1e-9));
check('derived rate from a 10% markup is clamped up to the minimum', () => {
  assert.ok(Math.abs(policy.derivedSellRate(10, 'percent', 10) - 13.5) < 1e-9);
});
check('derived rate from a fixed markup below the minimum is clamped up', () => {
  assert.ok(Math.abs(policy.derivedSellRate(10, 'fixed', 1) - 13.5) < 1e-9);
});
check('derived rate above the minimum is kept', () => {
  assert.ok(Math.abs(policy.derivedSellRate(10, 'percent', 50) - 15) < 1e-9);
});
check('isAtOrAboveMinimum: exact minimum passes, a hair below fails', () => {
  assert.equal(policy.isAtOrAboveMinimum(13.5, 10), true);
  assert.equal(policy.isAtOrAboveMinimum(13.49, 10), false);
});
check('isAtOrAboveMinimum tolerates floating-point noise at the minimum', () => {
  assert.equal(policy.isAtOrAboveMinimum(0.135, 0.1), true);
});

console.log('\norderable gate (assessOrderable)');
check('fresh cost at or above minimum is orderable', () => {
  const r = policy.assessOrderable(good(), { now: NOW });
  assert.equal(r.ok, true); assert.equal(r.code, null);
});
check('missing cost fails closed (COST_MISSING)', () => {
  const r = policy.assessOrderable(good({ cost_inr: null }), { now: NOW });
  assert.equal(r.ok, false); assert.equal(r.code, 'COST_MISSING');
});
check('cost not refreshed in 12 hours fails closed (COST_STALE)', () => {
  const r = policy.assessOrderable(good({ cost_checked_at: NOW - 13 * HOUR }), { now: NOW });
  assert.equal(r.code, 'COST_STALE');
});
check('cost refreshed exactly 12 hours ago is still fresh', () => {
  assert.equal(policy.assessOrderable(good({ cost_checked_at: NOW - 12 * HOUR }), { now: NOW }).ok, true);
});
check('missing refresh timestamp is stale, not fresh', () => {
  assert.equal(policy.assessOrderable(good({ cost_checked_at: null }), { now: NOW }).code, 'COST_STALE');
});
check('selling below the minimum is refused (BELOW_MINIMUM)', () => {
  const r = policy.assessOrderable(good({ admin_rate: 13 }), { now: NOW });
  assert.equal(r.code, 'BELOW_MINIMUM');
});
check('a 25 percent markup (the bug) is refused', () => {
  assert.equal(policy.assessOrderable(good({ admin_rate: 12.5 }), { now: NOW }).code, 'BELOW_MINIMUM');
});
check('no-profit accounts pay the cost, so the minimum does not apply', () => {
  assert.equal(policy.assessOrderable(good({ admin_rate: 1 }), { noProfit: true, now: NOW }).ok, true);
});
check('no-profit accounts still need a fresh, known cost', () => {
  assert.equal(policy.assessOrderable(good({ cost_inr: null }), { noProfit: true, now: NOW }).code, 'COST_MISSING');
  assert.equal(policy.assessOrderable(good({ cost_checked_at: NOW - 13 * HOUR }), { noProfit: true, now: NOW }).code, 'COST_STALE');
});

console.log('\nrounding and totals');
check('minimum total for 1000 units at ₹13.50 per 1000 is 1350 paise', () => {
  assert.equal(policy.minimumPaise(1000, 10), 1350);
});
check('a fractional rate keeps the total at or above the minimum', () => {
  const cost = 0.45;
  const min = policy.minimumPaise(333, cost);
  const pricing = money.computePricing({ qty: 333, adminRate: policy.minSellRate(cost), baseRate: cost, noProfit: false, coupon: null });
  assert.ok(pricing.final >= min, `final ${pricing.final} below minimum ${min}`);
});
check('computePricing reports a below-minimum price honestly; the order gate refuses it', () => {
  const p = money.computePricing({ qty: 1000, adminRate: 12.5, baseRate: 10, noProfit: false, coupon: null });
  assert.equal(p.final, 1250);
  assert.ok(p.final < policy.minimumPaise(1000, 10));
});
check('a cost timestamp in the future is not fresh (fail closed)', () => {
  assert.equal(policy.isCostFresh({ cost_checked_at: NOW + 2 * HOUR }, NOW), false);
  assert.equal(policy.isCostFresh({ cost_checked_at: NOW + 30 * 1000 }, NOW), true);
});
check('no-profit total is the cost, not the selling rate', () => {
  const p = money.computePricing({ qty: 1000, adminRate: 99, baseRate: 10, noProfit: true, coupon: null });
  assert.equal(p.final, 1000);
});

console.log('\ncoupon clamp');
check('a 100 percent coupon cannot take the total below the minimum', () => {
  const p = money.computePricing({
    qty: 1000, adminRate: 13.5, baseRate: 10, noProfit: false,
    coupon: { type: 'percent', value: 100 },
  });
  assert.ok(p.final >= policy.minimumPaise(1000, 10), `final ${p.final}`);
  assert.equal(p.final, 1350);
});
check('a fixed coupon larger than the margin is clamped to the margin', () => {
  const p = money.computePricing({
    qty: 1000, adminRate: 20, baseRate: 10, noProfit: false,
    coupon: { type: 'fixed_inr', value: 100000 },
  });
  assert.equal(p.final, 1350);
});
check('a small coupon within the margin is honoured', () => {
  const p = money.computePricing({
    qty: 1000, adminRate: 20, baseRate: 10, noProfit: false,
    coupon: { type: 'fixed_inr', value: 100 },
  });
  assert.equal(p.final, 2000 - 100);
});
check('clampDiscount never returns a negative discount', () => {
  assert.equal(money.clampDiscount(500, 1350, 1350), 0);
  assert.equal(money.clampDiscount(-5, 1350, 1000), 0);
});

console.log('\ncustomer visibility (servicePrice)');
check('a fresh, minimum-priced service is shown', () => {
  assert.equal(servicePrice.isCustomerVisible(good(), false, NOW), true);
});
check('a service with a stale cost is hidden', () => {
  assert.equal(servicePrice.isCustomerVisible(good({ cost_checked_at: NOW - 13 * HOUR }), false, NOW), false);
});
check('a service below the minimum is hidden, with status below_minimum', () => {
  const r = servicePrice.assessServicePrice(good({ admin_rate: 12 }), { noProfit: false, now: NOW });
  assert.equal(r.status, 'below_minimum');
  assert.equal(servicePrice.isCustomerVisible(good({ admin_rate: 12 }), false, NOW), false);
});
check('no-profit visibility and rate come from the trusted cost', () => {
  const r = servicePrice.assessServicePrice(good({ admin_rate: 1 }), { noProfit: true, now: NOW });
  assert.equal(r.status, 'ok');
  assert.equal(servicePrice.sellingRate(good({ admin_rate: 1 }), true), 10);
});
check('no-profit with an unknown cost is hidden, never shown at the raw supplier rate', () => {
  const s = good({ cost_inr: null, provider_rate: 0.5 });
  assert.equal(Number.isNaN(servicePrice.sellingRate(s, true)), true);
  assert.equal(servicePrice.isCustomerVisible(s, true), false);
});

console.log(`\npricing floor tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
