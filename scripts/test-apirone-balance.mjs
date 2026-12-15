// Wallet balance parsing. The Withdraw button depends on this: a balance read as null keeps
// every coin disabled. Shapes follow https://apirone.com/docs/account (GET .../balance).
// Run: node --import ./scripts/support/register-dotenv-stub.mjs scripts/test-apirone-balance.mjs
import assert from 'node:assert/strict';
const { parseWalletBalance } = await import('../server/lib/apirone.js');

let passed = 0, failed = 0;
const t = (name, fn) => { try { fn(); passed++; console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); } };

t('documented shape: { account, balance: [ { currency, available, total } ] }', () => {
  const d = { account: 'apr-x', balance: [{ currency: 'ltc', available: 25000000, total: 30000000 }] };
  assert.equal(parseWalletBalance(d, 'ltc'), 25000000);          // spendable amount, not total
});
t('zero balance is 0, not unknown', () => {
  assert.equal(parseWalletBalance({ balance: [{ currency: 'ltc', available: 0, total: 0 }] }, 'ltc'), 0);
});
t('coin missing from the list means the account holds none: 0', () => {
  assert.equal(parseWalletBalance({ balance: [{ currency: 'btc', available: 5, total: 5 }] }, 'ltc'), 0);
});
t('token codes with @ match exactly', () => {
  const d = { balance: [{ currency: 'usdt@trx', available: 12000000, total: 12000000 }, { currency: 'trx', available: 1, total: 1 }] };
  assert.equal(parseWalletBalance(d, 'usdt@trx'), 12000000);
});
t('"balances" array and upper-case codes are accepted', () => {
  assert.equal(parseWalletBalance({ balances: [{ currency: 'LTC', available: 7 }] }, 'ltc'), 7);
});
t('flat shapes still work', () => {
  assert.equal(parseWalletBalance({ ltc: 42 }, 'ltc'), 42);
  assert.equal(parseWalletBalance({ available: 9 }, 'ltc'), 9);
});
t('garbage is null, never a made-up number', () => {
  assert.equal(parseWalletBalance(null, 'ltc'), null);
  assert.equal(parseWalletBalance('x', 'ltc'), null);
  assert.equal(parseWalletBalance({ balance: [{ currency: 'ltc', available: 'n/a' }] }, 'ltc'), null);
  assert.equal(parseWalletBalance({ nothing: true }, 'ltc'), null);
});
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
