// Apirone coin map — codes and decimals for the enabled deposit coins.
//   run: node scripts/test-apirone-coins.mjs
// Reads the CURRENCY_MAP block from source, because apirone.js cannot load without
// the full server dependencies (dotenv, express). The codes and units-factors were
// checked against Apirone's service documentation.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(path.join(ROOT, 'server', 'lib', 'apirone.js'), 'utf8');
const block = src.match(/export const CURRENCY_MAP = \{([\s\S]*?)\n\};/);
assert.ok(block, 'CURRENCY_MAP block found');
const map = {};
for (const m of block[1].matchAll(/^\s*([A-Z0-9_]+):\s*\{\s*code:\s*'([^']+)',\s*decimals:\s*(\d+)/gm)) {
  map[m[1]] = { code: m[2], decimals: Number(m[3]) };
}

const expected = {
  LTC: ['ltc', 8], BTC: ['btc', 8], BCH: ['bch', 8], DOGE: ['doge', 8], TRX: ['trx', 6], GRAM: ['gram', 9],
  TRC20_USDT: ['usdt@trx', 6], BEP20_USDT: ['usdt@bnb', 18], ERC20_USDT: ['usdt@eth', 6],
  TRC20_USDC: ['usdc@trx', 6], ERC20_USDC: ['usdc@eth', 6], TON_USDT: ['usdt@ton', 6],
};
let n = 0;
for (const [id, [code, dec]] of Object.entries(expected)) {
  assert.equal(map[id]?.code, code, `${id} code`);
  assert.equal(map[id]?.decimals, dec, `${id} decimals`);
  n++;
}
// 18-decimal coins need a BigInt-safe path first, so they stay out until enabled on purpose.
for (const id of ['ETH', 'BNB', 'BEP20_USDC']) {
  assert.equal(map[id], undefined, `${id} must stay disabled`);
  n++;
}
console.log(`PASS ${n} checks`);
