// Withdrawal default addresses, network validation, and live supplier balances.
// Read-only: no transfer, no balance write. Run:
//   node scripts/test-withdraw-defaults.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const D = await import(path.join(ROOT, 'server', 'lib', 'withdrawDefaults.js'));
const A = await import(path.join(ROOT, 'server', 'lib', 'apirone.js'));
const S = await import(path.join(ROOT, 'server', 'lib', 'supplierBalance.js'));

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); }
};
const ta = async (name, fn) => {
  try { await fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); }
};

console.log('\ndefault addresses');
t('LTC default is a valid bech32 Litecoin address', () => {
  assert.equal(D.normalizeWithdrawalAddress('LTC', D.DEFAULT_WITHDRAW_ADDRESSES.LTC), 'ltc1q8x77vwhdktpng6y9wwwm8n5wu5rkxhzeevlv8q');
});
t('USDT BEP20 and ERC20 default is a valid EVM address (stored lowercase)', () => {
  const want = '0x3a2de40e8c61166e6e09bc911580f87bb989d034';
  assert.equal(D.normalizeWithdrawalAddress('BEP20_USDT', D.DEFAULT_WITHDRAW_ADDRESSES.BEP20_USDT), want);
  assert.equal(D.normalizeWithdrawalAddress('ERC20_USDT', D.DEFAULT_WITHDRAW_ADDRESSES.ERC20_USDT), want);
});
t('BEP20 and ERC20 share the same address (EVM)', () => {
  assert.equal(D.DEFAULT_WITHDRAW_ADDRESSES.BEP20_USDT, D.DEFAULT_WITHDRAW_ADDRESSES.ERC20_USDT);
});
t('no default is offered for TRC20 (no address was supplied)', () => {
  assert.equal(D.DEFAULT_WITHDRAW_ADDRESSES.TRC20_USDT, undefined);
});
t('Polygon is not a withdrawable network (no Apirone currency code)', () => {
  assert.equal(A.CURRENCY_MAP.POLYGON_USDT, undefined);
  assert.ok(A.UNSUPPORTED_CURRENCIES.POLYGON_USDT);
  assert.equal(D.DEFAULT_WITHDRAW_ADDRESSES.POLYGON_USDT, undefined);
});

console.log('\nnetwork validation');
t('an EVM address is refused for the TRC20 network', () => {
  assert.equal(D.normalizeWithdrawalAddress('TRC20_USDT', D.DEFAULT_WITHDRAW_ADDRESSES.BEP20_USDT), null);
});
t('a Tron address is refused for BEP20/ERC20', () => {
  assert.equal(D.normalizeWithdrawalAddress('BEP20_USDT', 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf'), null);
});
t('malformed EVM address is refused', () => {
  assert.equal(D.normalizeWithdrawalAddress('ERC20_USDT', '0x3a2DE40e8C61166e6E09bc911580f87bB98'), null);
  assert.equal(D.normalizeWithdrawalAddress('ERC20_USDT', ''), null);
  assert.equal(D.normalizeWithdrawalAddress('LTC', 'not-an-address'), null);
});

console.log('\nlive supplier balances');
const rows = [
  { id: 1, name: 'Good', adapter: 'ok', currency: 'USD', active: 1 },
  { id: 2, name: 'Down', adapter: 'down', currency: 'USD', active: 1 },
  { id: 3, name: 'Junk', adapter: 'junk', currency: 'INR', active: 1 },
];
const db = { prepare: () => ({ all: () => rows }) };
let calls = 0;
const adapterFor = (name) => ({
  balance: async () => {
    calls++;
    if (name === 'ok') return { balance: 1234.5, currency: 'USD' };
    if (name === 'down') throw new Error('gateway timeout key=SECRET123');
    return { balance: 'abc' };
  },
});

await ta('each supplier shows its balance; failures show an error, never a number', async () => {
  S.resetSupplierBalanceCache();
  const out = await S.liveSupplierBalances(db, { now: 1_000_000, adapterFor });
  assert.equal(out.providers[0].balance, 1234.5);
  assert.equal(out.providers[0].error, null);
  assert.equal(out.providers[1].balance, null);
  assert.ok(out.providers[1].error);
  assert.equal(out.providers[2].balance, null, 'a non-numeric balance must not be shown');
  assert.equal(out.cached, false);
});
await ta('the result is cached for 60 seconds (no extra supplier calls)', async () => {
  const before = calls;
  const out = await S.liveSupplierBalances(db, { now: 1_030_000, adapterFor });
  assert.equal(out.cached, true);
  assert.equal(calls, before);
});
await ta('after the cache expires the balances are read again', async () => {
  const before = calls;
  const out = await S.liveSupplierBalances(db, { now: 1_100_001, adapterFor });
  assert.equal(out.cached, false);
  assert.ok(calls > before);
});
await ta('a provider error never reaches the admin page (it can echo keys or URLs)', async () => {
  S.resetSupplierBalanceCache();
  const out = await S.liveSupplierBalances(db, { now: 7, adapterFor });
  const shown = JSON.stringify(out);
  assert.equal(shown.includes('SECRET123'), false);
  assert.equal(shown.includes('gateway timeout'), false);
  assert.ok(out.providers[1].error.startsWith('Balance unavailable'));
});

console.log(`\nwithdraw defaults tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
