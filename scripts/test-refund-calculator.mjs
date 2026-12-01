// The admin partial-refund calculator must agree with the server's suggestion,
// and must refuse nonsense input instead of guessing.
// Run: node scripts/test-refund-calculator.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const calc = await import(path.join(ROOT, 'client', 'src', 'lib', 'refundCalculator.js'));
const server = await import(path.join(ROOT, 'server', 'lib', 'refundCandidates.js'));

let passed = 0;
let failed = 0;
function check(name, fn) {
  try { fn(); passed += 1; console.log(`  ok   ${name}`); }
  catch (e) { failed += 1; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

console.log('\nworked example from the brief');
check('base 30, refund 10, paid 60 → credit 20', () => {
  const r = calc.calculatePartialCredit({ paidPaise: 6000, supplierBase: '30', supplierRefund: '10' });
  assert.equal(r.ok, true);
  assert.equal(r.paise, 2000);
});

console.log('\nagrees with the server suggestion');
const cases = [
  { paidPaise: 6000, supplierBase: 30, supplierRefund: 10 },
  { paidPaise: 12805, supplierBase: 128.05, supplierRefund: 64.025 },
  { paidPaise: 999, supplierBase: 3, supplierRefund: 1 },
  { paidPaise: 100000, supplierBase: 7, supplierRefund: 0 },
  { paidPaise: 100000, supplierBase: 7, supplierRefund: 7 },
  { paidPaise: 4500, supplierBase: 0.45, supplierRefund: 0.15 },
];
for (const c of cases) {
  check(`paid ${c.paidPaise}, base ${c.supplierBase}, refund ${c.supplierRefund}`, () => {
    const mine = calc.calculatePartialCredit({
      paidPaise: c.paidPaise, supplierBase: String(c.supplierBase), supplierRefund: String(c.supplierRefund),
    });
    const theirs = server.suggestedRefundPaise({
      paidPaise: c.paidPaise, supplierRefund: c.supplierRefund, supplierBase: c.supplierBase,
      remains: 0, quantity: 1,
    });
    assert.equal(mine.paise, theirs);
  });
}

console.log('\ninvalid input is refused, not guessed');
check('missing base is refused', () => {
  assert.equal(calc.calculatePartialCredit({ paidPaise: 6000, supplierBase: '', supplierRefund: '10' }).ok, false);
});
check('zero base is refused', () => {
  assert.equal(calc.calculatePartialCredit({ paidPaise: 6000, supplierBase: '0', supplierRefund: '10' }).ok, false);
});
check('negative refund is refused', () => {
  assert.equal(calc.calculatePartialCredit({ paidPaise: 6000, supplierBase: '30', supplierRefund: '-1' }).ok, false);
});
check('refund larger than base is refused, not capped silently', () => {
  const r = calc.calculatePartialCredit({ paidPaise: 6000, supplierBase: '30', supplierRefund: '31' });
  assert.equal(r.ok, false);
});
check('credit never exceeds what the customer paid', () => {
  const r = calc.calculatePartialCredit({ paidPaise: 6000, supplierBase: '30', supplierRefund: '30' });
  assert.equal(r.paise, 6000);
});
check('comma and rupee symbol in typed amounts are accepted', () => {
  const r = calc.calculatePartialCredit({ paidPaise: 300000, supplierBase: '₹ 1,200', supplierRefund: '₹ 300' });
  assert.equal(r.paise, 75000);
});

console.log('\nrupee entry');
check('rupeesToPaise converts a typed amount to paise', () => {
  assert.equal(calc.rupeesToPaise('20'), 2000);
  assert.equal(calc.rupeesToPaise('19.99'), 1999);
  assert.equal(calc.rupeesToPaise('₹ 1,000.50'), 100050);
});
check('rupeesToPaise rejects zero, blanks and text', () => {
  assert.equal(calc.rupeesToPaise('0'), null);
  assert.equal(calc.rupeesToPaise(''), null);
  assert.equal(calc.rupeesToPaise('abc'), null);
});

console.log(`\nrefund calculator tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
