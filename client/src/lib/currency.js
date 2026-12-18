// Display-only currency for customers (INR / USD / EUR). The wallet, prices and
// every charge stay in INR on the server; this only changes how amounts are shown.
export const CURRENCIES = {
  INR: { symbol: '₹', locale: 'en-IN', label: '₹ INR' },
  USD: { symbol: '$', locale: 'en-US', label: '$ USD' },
  EUR: { symbol: '€', locale: 'de-DE', label: '€ EUR' },
};
const KEY = 'instasmm_currency';
let current = 'INR';
let active = false;            // only the customer area turns conversion on
let rates = { USD: 0, EUR: 0 }; // INR per 1 unit
let version = 0;
const subs = new Set();
export const subscribeCurrency = (f) => { subs.add(f); return () => subs.delete(f); };
export const currencyVersion = () => version;
const emit = () => { version += 1; subs.forEach((f) => f()); };

try { const v = localStorage.getItem(KEY); if (v && CURRENCIES[v]) current = v; } catch { /* storage unavailable */ }

export const getCurrency = () => current;
export function setCurrency(code) {
  if (!CURRENCIES[code]) return;
  current = code;
  try { localStorage.setItem(KEY, code); } catch { /* ignore */ }
  emit();
}
export function setCurrencyActive(on) { if (active !== on) { active = on; emit(); } }
export function setRates(r) {
  const next = { USD: Number(r?.USD) || 0, EUR: Number(r?.EUR) || 0 };
  if (next.USD !== rates.USD || next.EUR !== rates.EUR) { rates = next; emit(); }
}

// Format a numeric value in a currency. Normal amounts use 2 decimals; a
// positive value below 0.01 keeps 4 significant digits, so a small USD/EUR
// total (for example ₹0.45 → $0.0054) never collapses to $0.00.
export function formatMoneyValue(value, code = current, digits = 2) {
  const { symbol, locale } = CURRENCIES[code] || CURRENCIES.INR;
  const n = Number(value);
  const safe = Number.isFinite(n) ? n : 0;
  const abs = Math.abs(safe);
  const tiny = abs > 0 && abs < 0.01;
  const text = abs.toLocaleString(locale, tiny
    ? { maximumSignificantDigits: 4, maximumFractionDigits: 8 }
    : { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return (safe < 0 ? '-' : '') + symbol + text;
}

// Returns a formatted string in the chosen currency, or null when the amount should stay in INR.
export function convertPaise(paise, digits = 2) {
  if (!active || current === 'INR') return null;
  const rate = rates[current];
  if (!rate) return null; // rate not loaded yet: keep showing INR rather than a wrong number
  const n = Number(paise);
  const value = (Number.isFinite(n) ? n / 100 : 0) / rate;
  return formatMoneyValue(value, current, digits);
}

// Like convertPaise, but for per-1000 rates: a tiny positive rate is never rounded to zero.
// At 0.01 and above it shows 2-4 decimals; below that it keeps 4 significant digits.
export function convertRate(rupees) {
  if (!active || current === 'INR') return null;
  const rate = rates[current];
  if (!rate) return null;
  const value = Number(rupees) / rate;
  if (!Number.isFinite(value) || value <= 0) return null;
  const { symbol, locale } = CURRENCIES[current];
  const opts = value >= 0.01
    ? { minimumFractionDigits: 2, maximumFractionDigits: 4 }
    : { maximumSignificantDigits: 4, maximumFractionDigits: 8 };
  return (value < 0 ? '-' : '') + symbol + value.toLocaleString(locale, opts);
}
