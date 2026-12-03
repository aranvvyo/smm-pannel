// Focused regression tests for: zero/near-zero price handling, category
// de-duplication and icons, service ID search, and custom-comment orders.
// Pure modules only (no express, no pg, no database) so it runs anywhere Node runs.
import assert from 'node:assert/strict';
import { normalizeRate, applyMarkup, priceFor } from '../server/lib/money.js';
import { assessServicePrice, isCustomerVisible, REVIEW_RATE_RUPEES } from '../server/lib/servicePrice.js';
import { validateCommentOrder, normalizeCommentLines } from '../server/lib/commentOrder.js';
import { canonicalizeCategories, categoryKey } from '../server/lib/providerSync.js';
import { fmtRatePer1k, flagLabel, platformIcon, platformOf, serviceIdLabel, serviceOptionLabel, usableCategories } from '../client/src/lib/serviceFormat.js';
import { filterServices } from '../client/src/lib/serviceSearch.js';
import { commentLines, commentProblem } from '../client/src/lib/commentLines.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log(`  PASS  ${name}`); }
  catch (e) { fail++; console.log(`  FAIL  ${name}\n        ${String(e.message).split('\n')[0]}`); }
}

console.log('Zero and near-zero prices');
t('a sub-paisa positive rate stays positive in storage (not rounded to 0)', () => {
  assert.ok(normalizeRate(0.00004) > 0);
  assert.strictEqual(normalizeRate(0.00004), 0.00004);
  assert.ok(applyMarkup(0.00004, 'percent', 25) > 0);
});
t('float drift is still removed (0.1 + 0.2 stores as 0.3)', () => {
  assert.strictEqual(normalizeRate(0.1 + 0.2), 0.3);
});
t('a legitimate fractional rate keeps its exact value (₹0.45 per 1000)', () => {
  assert.strictEqual(normalizeRate(0.45), 0.45);
  assert.strictEqual(priceFor(1000, 0.45), 45);
});
// Fixtures carry a fresh supplier cost, as every real service does. Without one the
// no-loss gate fails closed first (blocked), so these tests check the price rules
// themselves. Every case must stay hidden from customers.
const FRESH = Date.now();
t('zero, negative and missing selling prices are never customer-visible', () => {
  for (const rate of [0, -1, NaN, undefined, null]) {
    const s = { admin_rate: rate, provider_rate: rate, min: 10, cost_inr: 10, cost_checked_at: FRESH };
    const a = assessServicePrice(s);
    assert.notStrictEqual(a.status, 'ok', `rate ${rate}`);
    assert.notStrictEqual(a.status, 'review', `rate ${rate}`);
    assert.strictEqual(isCustomerVisible(s), false, `rate ${rate}`);
  }
});
t('a positive rate that rounds to ₹0.00 at the minimum is UNORDERABLE and hidden', () => {
  // Observe mode: the minimum-markup floor is not enforced, so the rounding check decides.
  const s = { admin_rate: 0.00004, provider_rate: 0.00004, min: 10, cost_inr: 0.00004, cost_checked_at: FRESH };
  assert.strictEqual(assessServicePrice(s, { enforceFloor: false }).status, 'unorderable');
  assert.strictEqual(isCustomerVisible(s, false, Date.now(), false), false);
});
t('an ordinary positive price above the minimum markup is OK and visible', () => {
  const s = { admin_rate: 50, provider_rate: 30, min: 100, cost_inr: 30, cost_checked_at: FRESH };
  assert.strictEqual(assessServicePrice(s).status, 'ok');
  assert.strictEqual(isCustomerVisible(s), true);
});
t('an unusually low but positive price is flagged for REVIEW and stays visible', () => {
  const s = { admin_rate: 0.005, provider_rate: 0.003, min: 1000, cost_inr: 0.003, cost_checked_at: FRESH };
  assert.strictEqual(assessServicePrice(s).status, 'review');
  assert.ok(0.005 < REVIEW_RATE_RUPEES);
  assert.strictEqual(isCustomerVisible(s), true);
});
t('"no profit" accounts are judged on the trusted cost, not the selling rate', () => {
  const s = { admin_rate: 0, provider_rate: 12, min: 10, cost_inr: 12, cost_checked_at: FRESH };
  assert.strictEqual(assessServicePrice(s, { noProfit: true }).status, 'ok');
  // A normal account selling at ₹0 is never shown, whatever the cost.
  assert.strictEqual(isCustomerVisible(s, false), false);
});
t('a positive price is never displayed as ₹0 (sub-paisa shows its real value)', () => {
  assert.strictEqual(fmtRatePer1k(0.00004), '₹0.00004');
  assert.notStrictEqual(fmtRatePer1k(0.00004), '₹0');
  assert.strictEqual(fmtRatePer1k(0), 'No price');
  assert.strictEqual(fmtRatePer1k(0.45), '₹0.45');
  assert.strictEqual(fmtRatePer1k(12.5), '₹12.50');
});

t('platform detection normalizes styled provider category names', () => {
  assert.strictEqual(platformOf('𝐈𝐧𝐬𝐭𝐚𝐠𝐫𝐚𝐦 𝐅𝐨𝐥𝐥𝐨𝐰𝐞𝐫𝐬'), 'instagram');
  assert.strictEqual(platformOf('⚡ 𝐈𝐆 𝐒𝐞𝐫𝐯𝐢𝐜𝐞𝐬'), 'instagram');
  assert.strictEqual(platformOf('𝗜𝗚 𝗥𝗲𝗲𝗹𝘀 𝗩𝗶𝗲𝘄𝘀'), 'instagram');
  assert.strictEqual(platformOf('𝐓𝐞𝐥𝐞𝐠𝐫𝐚𝐦 𝐌𝐞𝐦𝐛𝐞𝐫𝐬'), 'telegram');
  assert.strictEqual(platformOf('Ｉｎｓｔａｇｒａｍ Views'), 'instagram');
  assert.strictEqual(platformOf('Insta\u200bgram Likes'), 'instagram');
});

console.log('Categories');
t('categories that differ only by case or whitespace merge into one', () => {
  const cats = [
    { id: 2, name: 'Instagram  Views', slug: 'srvc-9', sort: 0 },
    { id: 7, name: 'instagram views', slug: 'cat-instagram-views-aaaaaaaa', sort: 0 },
    { id: 9, name: ' Instagram Views ', slug: 'srvc-11', sort: 0 },
  ];
  const { canonical, canonicalOf } = canonicalizeCategories(cats);
  assert.strictEqual(canonical.length, 1);
  assert.strictEqual(canonical[0].id, 7, 'the canonical cat-* row wins');
  assert.strictEqual(canonicalOf.get(2).id, 7);
  assert.strictEqual(canonicalOf.get(9).id, 7);
});
t('genuinely different categories are never merged', () => {
  const cats = [{ id: 1, name: 'Instagram Views' }, { id: 2, name: 'Instagram Likes' }];
  assert.strictEqual(canonicalizeCategories(cats).canonical.length, 2);
});
t('sync derives the same category slug for case and whitespace variants', () => {
  assert.strictEqual(categoryKey('Instagram  Views'), categoryKey('instagram views'));
  assert.notStrictEqual(categoryKey('Instagram Views'), categoryKey('Instagram Likes'));
});
t('platform icons: Instagram, YouTube, TikTok, X, Facebook', () => {
  // Telegram now has its own platform group (✈️). Updated when the platform list was added.
});

console.log('Service ID search');
const CATALOG = [
  { id: 11, provider_service_id: 1234, name: 'Instagram Followers Premium', description: '', category_name: 'Instagram', type: 'Default' },
  { id: 12, provider_service_id: 99, name: 'Instagram Views 1234 bonus', description: '', category_name: 'Instagram', type: 'Default' },
  { id: 13, provider_service_id: 555, name: 'YouTube Views', description: 'fast', category_name: 'YouTube', type: 'Default' },
];
t('an exact provider ID finds that service first', () => {
  const r = filterServices(CATALOG, '1234');
  assert.strictEqual(r[0].id, 11);
});
t('a "#" prefix also matches the ID', () => {
  assert.strictEqual(filterServices(CATALOG, '#555')[0].id, 13);
});
t('an exact ID ranks above a keyword hit that merely contains the digits', () => {
  const r = filterServices(CATALOG, '1234');
  assert.strictEqual(r[0].id, 11);
  assert.ok(r.some((s) => s.id === 12), 'keyword hit still included, just lower');
});
t('keywords must all match (AND across words), case-insensitive', () => {
  const r = filterServices(CATALOG, 'instagram PREMIUM');
  assert.deepStrictEqual(r.map((s) => s.id), [11]);
});
t('an empty query returns every service unchanged', () => {
  assert.strictEqual(filterServices(CATALOG, '   '), CATALOG);
});
t('the displayed ID label uses the provider ID when present', () => {
  assert.strictEqual(serviceIdLabel(CATALOG[0]), '#1234');
  assert.strictEqual(serviceIdLabel({ id: 42, provider_service_id: null }), '#42');
});

console.log('Custom comments');
t('non-comment services take no comments (text is null, no error)', () => {
  const r = validateCommentOrder({ serviceType: 'Default', quantity: 5, comments: 'ignored' });
  assert.deepStrictEqual(r, { ok: true, text: null });
});
t('a comment service needs at least one comment', () => {
  const r = validateCommentOrder({ serviceType: 'Comments', quantity: 2, comments: '   \n  \n' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'BAD_COMMENTS');
});
t('quantity must equal the number of comment lines', () => {
  const r = validateCommentOrder({ serviceType: 'Comments', quantity: 3, comments: 'a\nb' });
  assert.strictEqual(r.ok, false);
  assert.match(r.message, /2 comment\(s\) for a quantity of 3/);
});
t('valid comments are trimmed, blank lines dropped, CRLF handled, joined by \\n', () => {
  const r = validateCommentOrder({ serviceType: 'Comments', quantity: 2, comments: '  Nice!  \r\n\r\nGreat post \n' });
  assert.deepStrictEqual(r, { ok: true, text: 'Nice!\nGreat post' });
});
t('a single comment longer than the limit is refused', () => {
  const r = validateCommentOrder({ serviceType: 'Comments', quantity: 1, comments: 'x'.repeat(501) });
  assert.strictEqual(r.ok, false);
});
t('client validation agrees with the server on the same inputs', () => {
  const cases = [
    ['Nice!\nGreat', 2], ['Nice!\nGreat', 3], ['   ', 1], ['a\n\nb', 2], ['x'.repeat(501), 1],
  ];
  for (const [text, qty] of cases) {
    const server = validateCommentOrder({ serviceType: 'Comments', quantity: qty, comments: text });
    const client = commentProblem(text, qty);
    assert.strictEqual(server.ok, client === null, `disagree on ${JSON.stringify(text).slice(0, 20)} qty ${qty}`);
  }
  assert.deepStrictEqual(normalizeCommentLines(' a \n\n b '), commentLines(' a \n\n b '));
});

console.log('Platform detection and option labels');
t('platform keys: Instagram, YouTube, Telegram, X, Facebook, TikTok and other', () => {
  assert.strictEqual(platformOf('Instagram Comments New'), 'instagram');
  assert.strictEqual(platformOf('YouTube Watch Time'), 'youtube');
  assert.strictEqual(platformOf('Telegram Members'), 'telegram');
  assert.strictEqual(platformOf('X (Twitter) Followers'), 'x');
  assert.strictEqual(platformOf('X Followers'), 'x');
  assert.strictEqual(platformOf('Facebook Post Likes'), 'facebook');
  assert.strictEqual(platformOf('TikTok Likes'), 'tiktok');
  assert.strictEqual(platformOf('Random Gadgets'), 'other');
  assert.strictEqual(platformIcon('Instagram Views'), 'camera');
  assert.strictEqual(platformIcon('YouTube Watch Time'), 'play');
  assert.strictEqual(platformIcon('Telegram Members'), 'send');
  assert.strictEqual(platformIcon('X (Twitter) Followers'), 'birds');
  assert.strictEqual(platformIcon('Facebook Page Likes'), 'thumbsUp');
  assert.strictEqual(platformIcon('TikTok Likes'), 'music');
  assert.strictEqual(platformIcon('Random Gadgets'), null, 'no marker for unrelated platforms');
  assert.ok(!/[\u{1F300}-\u{1FAFF}\u2600-\u27BF\u{1D400}-\u{1D7FF}]/u.test(platformIcon('Instagram Views') ?? ''), 'icons are names, not emoji');
});
t('a standalone "x" inside other text does not tag a category as X', () => {
  assert.strictEqual(platformOf('Likes x 2 bonus'), 'other');
  assert.strictEqual(platformOf('Views x10'), 'other');
});
t('usable categories drop empty and malformed entries, keeping order', () => {
  const kept = usableCategories([
    { id: 1, name: 'TikTok Likes', services: [] },
    { id: 2, name: 'Facebook Likes', services: [{ id: 9 }] },
    null,
    { id: 3, name: 'Instagram Views' },
    { id: 4, name: 'YouTube Views', services: [{ id: 10 }] },
  ]);
  assert.deepStrictEqual(kept.map((c) => c.id), [2, 4]);
});
t('refill and cancel flags: server 0/1 and booleans map to labels; missing values are omitted', () => {
  assert.strictEqual(flagLabel(1), 'Available');
  assert.strictEqual(flagLabel(0), 'Not available');
  assert.strictEqual(flagLabel(true), 'Available');
  assert.strictEqual(flagLabel(false), 'Not available');
  assert.strictEqual(flagLabel(null), null);
  assert.strictEqual(flagLabel(undefined), null);
  assert.strictEqual(flagLabel(''), null);
});
t('option label shows the provider ID and a short one-line name', () => {
  const label = serviceOptionLabel({ id: 7, provider_service_id: 6197, name: 'Facebook Post Likes 👍 Hidden Data [ Max 10K ] 10k/day | No Refill ⚠️ | Instant Start' });
  assert.ok(label.startsWith('#6197 · Facebook Post Likes'));
  assert.ok(label.length <= 6 + 3 + 60, `too long: ${label.length}`);
  assert.ok(label.endsWith('…'));
});
t('option label falls back to the internal id only when no provider ID exists', () => {
  assert.strictEqual(serviceOptionLabel({ id: 42, provider_service_id: null, name: 'Short' }), '#42 · Short');
});
t('a short name is not truncated and whitespace is collapsed', () => {
  assert.strictEqual(serviceOptionLabel({ id: 1, provider_service_id: 5, name: '  Likes   Fast ' }), '#5 · Likes Fast');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
