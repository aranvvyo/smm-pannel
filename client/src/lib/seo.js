import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

/**
 * Per-route document metadata for the single-page app.
 *
 * Social crawlers and most non-Google bots do not run JavaScript, so the server
 * ALSO rewrites the same tags in the HTML it sends (server/lib/seoMeta.js).
 * Keep the two page maps in sync.
 */
export const DEFAULT_TITLE = 'InstaSMM — Crypto Deposit SMM Panel | Buy Followers, Likes & Views';
export const DEFAULT_DESCRIPTION =
  'InstaSMM is a crypto deposit SMM panel with instant auto-delivery. Buy Instagram followers, likes and views, plus YouTube, TikTok and Telegram services — pay with USDT or Litecoin.';

// Only public, indexable pages. Everything else (client area, admin, auth)
// is explicitly noindex.
export const PUBLIC_SEO = {
  '/': {
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
  },
  '/terms': {
    title: 'Terms of Service — InstaSMM SMM Panel',
    description:
      'The terms that govern an InstaSMM account: ordering, delivery estimates, wallet balances, prohibited content and account suspension.',
  },
  '/refund-policy': {
    title: 'Refund, Deposit & Payment Policy — InstaSMM',
    description:
      'How InstaSMM handles crypto deposits, wallet refunds, cancellations, refills and replacements, and what to do when an order fails.',
  },
  '/privacy': {
    title: 'Privacy Policy — InstaSMM SMM Panel',
    description:
      'What data InstaSMM collects, how it is stored and protected, which processors are used for payments, and how to request deletion.',
  },
};

const PRIVATE_ROBOTS = 'noindex, nofollow';

function normalize(pathname) {
  const p = String(pathname || '/').split(/[?#]/)[0];
  return p.length > 1 ? p.replace(/\/+$/, '') || '/' : '/';
}

function upsertMeta(attr, key, content) {
  let el = document.head.querySelector(`meta[${attr}="${key}"]`);
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
}

function absoluteUrl(path) {
  const link = document.head.querySelector('link[rel="canonical"]');
  let origin = '';
  try { origin = link ? new URL(link.href).origin : window.location.origin; }
  catch { origin = window.location.origin; }
  return origin + (path === '/' ? '/' : path);
}

export function SeoManager() {
  const { pathname } = useLocation();

  useEffect(() => {
    const path = normalize(pathname);
    const page = PUBLIC_SEO[path];
    const title = page ? page.title : DEFAULT_TITLE;
    const description = page ? page.description : DEFAULT_DESCRIPTION;

    document.title = title;
    upsertMeta('name', 'description', description);
    upsertMeta('name', 'robots', page ? 'index, follow, max-image-preview:large, max-snippet:-1' : PRIVATE_ROBOTS);
    upsertMeta('property', 'og:title', title);
    upsertMeta('property', 'og:description', description);
    upsertMeta('name', 'twitter:title', title);
    upsertMeta('name', 'twitter:description', description);

    const url = absoluteUrl(path);
    upsertMeta('property', 'og:url', url);
    const canonical = document.head.querySelector('link[rel="canonical"]');
    if (canonical && page) canonical.setAttribute('href', url);
  }, [pathname]);

  return null;
}
