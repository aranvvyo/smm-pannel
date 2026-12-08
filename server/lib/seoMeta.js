import { readFileSync, statSync } from 'node:fs';
import { config } from '../config.js';

/**
 * Server-side SEO tags for the single-page app.
 *
 * Google executes the bundle, but link unfurlers (WhatsApp, X, Telegram,
 * Facebook, Slack) and most non-Google crawlers only read the HTML they are
 * served. The build produces one index.html, so each public route's tags are
 * rewritten here before the file is sent. Keep this map in sync with
 * client/src/lib/seo.js.
 */
const PAGES = {
  '/': {
    title: 'InstaSMM — Crypto Deposit SMM Panel | Buy Followers, Likes & Views',
    description:
      'InstaSMM is a crypto deposit SMM panel with instant auto-delivery. Buy Instagram followers, likes and views, plus YouTube, TikTok and Telegram services — pay with USDT or Litecoin.',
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

const DEFAULT_PAGE = PAGES['/'];
const INDEX_ROBOTS = 'index, follow, max-image-preview:large, max-snippet:-1';
const NOINDEX_ROBOTS = 'noindex, nofollow';

/** Canonical origin: the configured public URL when it is a real host, else the brand domain. */
export function seoOrigin() {
  const pub = String(config.publicBaseUrl || '').replace(/\/+$/, '');
  if (/^https?:\/\//i.test(pub) && !/localhost|127\.0\.0\.1|\[::1\]/i.test(pub)) return pub;
  return `https://${config.brand.domain}`;
}

function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function normalizePath(pathname) {
  const p = String(pathname || '/').split('?')[0].split('#')[0];
  return p.length > 1 ? p.replace(/\/+$/, '') || '/' : '/';
}

/** Rewrite title/description/robots/canonical/og/twitter tags in a built index.html. */
export function applySeo(html, pathname) {
  const path = normalizePath(pathname);
  const page = PAGES[path];
  const title = page ? page.title : DEFAULT_PAGE.title;
  const description = page ? page.description : DEFAULT_PAGE.description;
  const origin = seoOrigin();
  const url = page ? origin + (path === '/' ? '/' : path) : origin + path;
  const robots = page ? INDEX_ROBOTS : NOINDEX_ROBOTS;

  return html
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${esc(title)}</title>`)
    .replace(/<meta name="description" content="[^"]*"\s*\/?>/i, `<meta name="description" content="${esc(description)}" />`)
    .replace(/<meta name="robots" content="[^"]*"\s*\/?>/i, `<meta name="robots" content="${robots}" />`)
    .replace(/<link rel="canonical" href="[^"]*"\s*\/?>/i, `<link rel="canonical" href="${esc(url)}" />`)
    .replace(/<meta property="og:title" content="[^"]*"\s*\/?>/i, `<meta property="og:title" content="${esc(title)}" />`)
    .replace(/<meta property="og:description" content="[^"]*"\s*\/?>/i, `<meta property="og:description" content="${esc(description)}" />`)
    .replace(/<meta property="og:url" content="[^"]*"\s*\/?>/i, `<meta property="og:url" content="${esc(url)}" />`)
    .replace(/<meta name="twitter:title" content="[^"]*"\s*\/?>/i, `<meta name="twitter:title" content="${esc(title)}" />`)
    .replace(/<meta name="twitter:description" content="[^"]*"\s*\/?>/i, `<meta name="twitter:description" content="${esc(description)}" />`);
}

// The built file is read once and re-read only when it changes on disk, so a
// rebuild during a running server is never served with stale asset hashes.
let cached = { mtime: -1, html: null };

export function readIndexHtml(file) {
  try {
    const { mtimeMs } = statSync(file);
    if (cached.html && cached.mtime === mtimeMs) return cached.html;
    const html = readFileSync(file, 'utf8');
    cached = { mtime: mtimeMs, html };
    return html;
  } catch {
    return null;
  }
}
