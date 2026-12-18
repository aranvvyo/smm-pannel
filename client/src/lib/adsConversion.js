// Google Ads purchase conversion helper.
// The tag is loaded only on the success page, and only after the backend has
// verified the order and claimed the one-time conversion.
const LOCAL_PREFIX = 'instasmm:purchase-tracked:';

export function hasTrackedLocally(transactionId) {
  try { return localStorage.getItem(LOCAL_PREFIX + transactionId) === '1'; } catch { return false; }
}

export function markTrackedLocally(transactionId) {
  try { localStorage.setItem(LOCAL_PREFIX + transactionId, '1'); } catch { /* storage unavailable */ }
}

function ensureTag(id) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  window.dataLayer = window.dataLayer || [];
  if (typeof window.gtag !== 'function') {
    // The standard Google tag stub: queue calls until gtag.js loads.
    window.gtag = function gtag() { window.dataLayer.push(arguments); };
  }
  window.gtag('js', new Date());
  if (!document.querySelector('script[data-instasmm-ads]')) {
    const s = document.createElement('script');
    s.async = true;
    s.dataset.instasmmAds = '1';
    s.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(id)}`;
    document.head.appendChild(s);
  }
}

// Fires one conversion event. Returns false when tracking is not configured.
export function firePurchaseConversion({ id, label, value, currency, transactionId }) {
  if (!id || !label || typeof window === 'undefined') return false;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return false;
  if (!['INR', 'USD', 'EUR'].includes(currency)) return false;
  ensureTag(id);
  window.gtag('config', id);
  window.gtag('event', 'conversion', {
    send_to: `${id}/${label}`,
    value: numeric,
    currency,
    transaction_id: transactionId,
  });
  return true;
}
