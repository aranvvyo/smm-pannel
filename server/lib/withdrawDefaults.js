// ---------------------------------------------------------------------------
// Default withdrawal destinations the owner configured. These are PUBLIC wallet
// addresses (no keys), offered as a one-click prefill in Manage Saved Addresses.
// Nothing is saved or sent automatically: the admin still saves the address and
// still types CONFIRM before any transfer.
//
// Networks: USDT on BEP20 and ERC20 share the same 0x address (EVM). Polygon is
// NOT offered: Apirone's official v2 API has no usdt@matic currency, so a Polygon
// withdrawal cannot be executed by this system. Do not send Polygon USDT to these
// addresses expecting this panel to move it.
// ---------------------------------------------------------------------------

export const DEFAULT_WITHDRAW_ADDRESSES = Object.freeze({
  LTC: 'ltc1q8x77vwhdktpng6y9wwwm8n5wu5rkxhzeevlv8q',
  BEP20_USDT: '0x3a2DE40e8C61166e6E09bc911580f87bB989D034',
  ERC20_USDT: '0x3a2DE40e8C61166e6E09bc911580f87bB989D034',
});

// Strict, network-specific validation. A TRC20 address never matches EVM, and the
// reverse, so a wrong network cannot be selected by accident.
export function normalizeWithdrawalAddress(currency, raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (currency === 'LTC') {
    const addr = s.replace(/^(litecoin:|LTC:)/i, '');
    if (/^ltc1[0-9a-z]{20,}$/.test(addr)) return addr;
    if (/^[LM3][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(addr)) return addr;
    return null;
  }
  if (currency === 'TRC20_USDT') return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(s) ? s : null;
  if (currency === 'BEP20_USDT' || currency === 'ERC20_USDT') {
    return /^0x[a-fA-F0-9]{40}$/.test(s) ? s.toLowerCase() : null;
  }
  return null;
}
