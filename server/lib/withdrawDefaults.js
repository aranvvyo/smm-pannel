// ---------------------------------------------------------------------------
// Withdrawal destinations: which networks the configured provider really
// supports, and strict per-network address validation.
//
// Supported list comes from the official Apirone v2 currency list
// (https://apirone.com/docs/currencies): btc, ltc, bch, doge, trx, usdt@trx,
// usdc@trx, eth, usdt@eth, usdc@eth, bnb, usdt@bnb, usdc@bnb, gram, usdt@ton.
// Polygon USDT (usdt@matic) is NOT in that list, so it is never offered.
//
// Public default addresses are only a prefill. Nothing is saved or sent by them.
// ---------------------------------------------------------------------------
import { CURRENCY_MAP, cryptoDecimals, cryptoCurrencyCode } from './apirone.js';

export const DEFAULT_WITHDRAW_ADDRESSES = Object.freeze({
  LTC: 'ltc1q8x77vwhdktpng6y9wwwm8n5wu5rkxhzeevlv8q',
  BEP20_USDT: '0x3a2DE40e8C61166e6E09bc911580f87bB989D034',
  ERC20_USDT: '0x3a2DE40e8C61166e6E09bc911580f87bB989D034',
});

// Human labels + ticker per internal currency id.
const LABEL = {
  BTC: ['Bitcoin', 'BTC'],
  LTC: ['Litecoin', 'LTC'],
  BCH: ['Bitcoin Cash', 'BCH'],
  DOGE: ['Dogecoin', 'DOGE'],
  TRX: ['TRON', 'TRX'],
  GRAM: ['GRAM (TON)', 'GRAM'],
  TRC20_USDT: ['USDT (TRC20)', 'USDT'],
  TRC20_USDC: ['USDC (TRC20)', 'USDC'],
  ERC20_USDT: ['USDT (ERC20)', 'USDT'],
  ERC20_USDC: ['USDC (ERC20)', 'USDC'],
  BEP20_USDT: ['USDT (BEP20)', 'USDT'],
  TON_USDT: ['USDT (TON)', 'USDT'],
};

// Every network this panel can withdraw on. Each one has a real Apirone code
// AND a validator below, so a saved or typed address cannot be on the wrong chain.
export const WITHDRAW_CURRENCIES = Object.freeze(
  Object.keys(LABEL)
    .filter((id) => CURRENCY_MAP[id])
    .map((id) => ({
      id,
      code: cryptoCurrencyCode(id),
      net: CURRENCY_MAP[id].net,
      label: LABEL[id][0],
      ticker: LABEL[id][1],
      decimals: cryptoDecimals(id),
      // 18-decimal tokens cannot be sent as an exact JSON number (beyond 2^53),
      // so only a full sweep is offered for them.
      amount_mode: cryptoDecimals(id) <= 12,
    }))
);

export function withdrawCurrency(id) {
  return WITHDRAW_CURRENCIES.find((c) => c.id === String(id || '').toUpperCase()) || null;
}

const BASE58 = '1-9A-HJ-NP-Za-km-z';

// Strict, network-specific validation. A TRC20 address never matches EVM, and
// the reverse, so a wrong network cannot be selected by accident.
export function normalizeWithdrawalAddress(currency, raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (currency === 'LTC') {
    const addr = s.replace(/^(litecoin:|LTC:)/i, '');
    if (/^ltc1[0-9a-z]{20,}$/i.test(addr)) return addr.toLowerCase();
    if (new RegExp(`^[LM3][${BASE58}]{25,34}$`).test(addr)) return addr;
    return null;
  }
  if (currency === 'BTC') {
    if (/^bc1[0-9a-z]{20,}$/i.test(s)) return s.toLowerCase();
    if (new RegExp(`^[13][${BASE58}]{25,34}$`).test(s)) return s;
    return null;
  }
  if (currency === 'BCH') {
    const addr = s.replace(/^bitcoincash:/i, '');
    if (/^[qp][a-z0-9]{41}$/i.test(addr)) return `bitcoincash:${addr.toLowerCase()}`;
    if (new RegExp(`^[13][${BASE58}]{25,34}$`).test(addr)) return addr;
    return null;
  }
  if (currency === 'DOGE') return new RegExp(`^D[${BASE58}]{33}$`).test(s) ? s : null;
  if (currency === 'TRX' || currency === 'TRC20_USDT' || currency === 'TRC20_USDC') {
    return new RegExp(`^T[${BASE58}]{33}$`).test(s) ? s : null;
  }
  if (currency === 'GRAM' || currency === 'TON_USDT') {
    // Raw form 0:<64 hex> or the friendly base64url form EQ…/UQ… (48 chars).
    if (/^-?\d+:[0-9a-fA-F]{64}$/.test(s)) return s;
    return /^(EQ|UQ|kQ|0Q)[A-Za-z0-9_-]{46}$/.test(s) ? s : null;
  }
  if (currency === 'BEP20_USDT' || currency === 'ERC20_USDT' || currency === 'ERC20_USDC') {
    return /^0x[a-fA-F0-9]{40}$/.test(s) ? s.toLowerCase() : null;
  }
  return null;
}

// The same validation used by the UI before it offers a currency.
export function addressHint(currency) {
  const c = withdrawCurrency(currency);
  if (!c) return 'Unsupported currency.';
  const hints = {
    LTC: 'ltc1… (bech32) or L/M/3… (legacy)',
    BTC: 'bc1… (bech32) or 1…/3… (legacy)',
    BCH: 'bitcoincash:q… or a legacy 1…/3… address',
    DOGE: 'D…',
    TRX: 'T… (34 characters)',
    GRAM: 'EQ…/UQ… or 0:<64 hex>',
    TRC20_USDT: 'T… (34 characters)',
    TRC20_USDC: 'T… (34 characters)',
    BEP20_USDT: '0x… (40 hex characters)',
    ERC20_USDT: '0x… (40 hex characters)',
    ERC20_USDC: '0x… (40 hex characters)',
    TON_USDT: 'EQ…/UQ… or 0:<64 hex>',
  };
  return hints[currency] || `a valid ${c.net} address`;
}
