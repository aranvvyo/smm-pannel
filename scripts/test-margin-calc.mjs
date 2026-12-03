// Admin margin calculator: exact 35% boundary, below-minimum and loss flags, markup route,
// bad input refused, and reset defaults. Run: node scripts/test-margin-calc.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { calculateMargin, CALC_DEFAULTS, MIN_MARKUP_PERCENT } = await import(path.join(ROOT, 'client', 'src', 'lib', 'marginCalc.js'));

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); }
};
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

t('minimum markup is 35 percent', () => assert.equal(MIN_MARKUP_PERCENT, 35));
t('selling at exactly 35% markup is allowed and not flagged', () => {
  const r = calculateMargin({ quantity: '1000', costPer1k: '10', sellPer1k: '13.5' });
  assert.equal(r.ok, true);
  close(r.profit, 3.5);
  close(r.markupPct, 35);
  assert.equal(r.belowMinimum, false);
  assert.equal(r.message, '');
});
t('a price below the minimum is flagged with the minimum price', () => {
  const r = calculateMargin({ quantity: '1000', costPer1k: '10', sellPer1k: '12' });
  assert.equal(r.belowMinimum, true);
  assert.equal(r.loss, false);
  assert.ok(r.message.includes('13.50'), r.message);
});
t('a price under cost is a loss', () => {
  const r = calculateMargin({ quantity: '2000', costPer1k: '10', sellPer1k: '8' });
  assert.equal(r.loss, true);
  close(r.profit, -4);
  assert.ok(r.message.includes('lose money'), r.message);
});
t('markup route: blank selling price uses the markup percent', () => {
  const r = calculateMargin({ quantity: '1000', costPer1k: '10', sellPer1k: '', markupPct: '35' });
  assert.equal(r.source, 'markup');
  close(r.sellPer1k, 13.5);
  assert.equal(r.belowMinimum, false);
});
t('margin is profit ÷ selling total and markup is profit ÷ cost total', () => {
  const r = calculateMargin({ quantity: '1000', costPer1k: '10', sellPer1k: '20' });
  close(r.marginPct, 50);
  close(r.markupPct, 100);
});
t('rupee signs and thousands separators are accepted', () => {
  const r = calculateMargin({ quantity: '1,000', costPer1k: '₹ 1,000', sellPer1k: '₹ 1,500' });
  assert.equal(r.ok, true);
  close(r.costTotal, 1000);
});
t('zero or blank quantity and cost are refused', () => {
  assert.equal(calculateMargin({ quantity: '0', costPer1k: '10', sellPer1k: '13.5' }).ok, false);
  assert.equal(calculateMargin({ quantity: '1000', costPer1k: '', sellPer1k: '13.5' }).ok, false);
});
t('no selling price and no markup is refused', () => {
  assert.equal(calculateMargin({ quantity: '1000', costPer1k: '10', sellPer1k: '', markupPct: '' }).ok, false);
});
t('a negative selling price is refused', () => {
  assert.equal(calculateMargin({ quantity: '1000', costPer1k: '10', sellPer1k: '-1' }).ok, false);
});
t('reset defaults: 1000 units, 35% markup, no prices typed', () => {
  assert.deepEqual({ ...CALC_DEFAULTS }, { quantity: '1000', costPer1k: '', sellPer1k: '', markupPct: '35' });
});

console.log(`\nmargin calculator tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
