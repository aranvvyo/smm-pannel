// Client-side success page, conversion helper and avatar wiring checks.
// Run: node scripts/test-success-client.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
let passed = 0, failed = 0;
const t = async (name, fn) => {
  try { await fn(); passed++; console.log('PASS  ' + name); }
  catch (e) { failed++; console.log('FAIL  ' + name + '\n      ' + String(e.message).split('\n')[0]); }
};

await t('Order Summary no longer shows the estimate note', () => {
  const src = read('client/src/pages/client/OrderPage.jsx');
  assert.doesNotMatch(src, /su-note/);
  assert.doesNotMatch(src, /Average estimate/i);
  assert.doesNotMatch(src, /can vary by about/i);
});
await t('estimate note is still kept in Terms content', () => {
  assert.match(read('client/src/content/additionalTerms.js'), /averages?|estimate/i);
});
await t('placing an order goes to /order/success with only the order reference', () => {
  const src = read('client/src/pages/client/OrderPage.jsx');
  assert.match(src, /\/order\/success\?order=\$\{encodeURIComponent\(d\.order\.order_ref\)\}/);
  assert.doesNotMatch(src, /nav\(`\/order\/success[^`]*(email|wallet|amount|price|card)/i);
});
await t('/order/success route is registered inside the client shell', () => {
  const app = read('client/src/App.jsx');
  assert.match(app, /path="\/order\/success"\s+element=\{<CurrencyPage><OrderSuccess \/><\/CurrencyPage>\}/);
  assert.match(read('client/src/components/ClientShell.jsx'), /\/\^\\\/order\\\/success\//);
});
await t('success page verifies and claims server-side, not from the URL', () => {
  const page = read('client/src/pages/client/OrderSuccess.jsx');
  assert.match(page, /\/api\/orders\/success\/verify/);
  assert.match(page, /\/api\/orders\/success\/claim/);
  assert.match(page, /\/api\/ads-config/);
  assert.doesNotMatch(page, /params\.get\('(value|amount|email|currency|transaction_id)'\)/);
  assert.match(page, /formatMoneyValue\(Number\(order\.value\), order\.currency\)/);
});
await t('success page has dashboard and order history actions and both themes', () => {
  const page = read('client/src/pages/client/OrderSuccess.jsx');
  assert.match(page, /to="\/dashboard"/);
  assert.match(page, /to="\/orders"/);
  assert.match(page, /Return to Dashboard/);
  assert.match(page, /View Order History/);
  const css = read('client/src/styles/clientTheme.css');
  assert.match(css, /\.cx-success-page/);
  assert.match(css, /\[data-theme="dark"\] \.client-shell \.card\.cx-success-card/);
  assert.match(css, /cxSuccessPop/);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*cx-success-mark/);
});
await t('five avatars: four boy-style and one girl-style, saved on the account', () => {
  const av = read('client/src/components/Avatar.jsx');
  const ids = [...av.matchAll(/id: '([a-z]+-\d)'/g)].map((m) => m[1]);
  assert.deepEqual(ids, ['boy-1', 'boy-2', 'boy-3', 'boy-4', 'girl-1']);
  assert.equal((av.match(/kind: 'boy'/g) || []).length, 4);
  assert.equal((av.match(/kind: 'girl'/g) || []).length, 1);
  assert.match(read('client/src/pages/client/Profile.jsx'), /updateAvatar\(id\)/);
  assert.match(read('client/src/contexts/AuthContext.jsx'), /\/api\/auth\/avatar/);
  assert.match(read('client/src/components/ClientShell.jsx'), /<UserAvatar avatar=\{user\?\.avatar\}/);
});
await t('samurai atmosphere layers exist for desktop and mobile, light and dark', () => {
  const shell = read('client/src/components/ClientShell.jsx');
  for (const cls of ['cx-atmos-sun', 'cx-atmos-slash', 'cx-atmos-ridge ridge-far', 'cx-atmos-ridge ridge-near', 'cx-atmos-embers']) {
    assert.ok(shell.includes(cls), cls);
  }
  const css = read('client/src/styles/clientTheme.css');
  assert.match(css, /\[data-theme="dark"\] \.cx-atmos-sun/);
  assert.match(css, /@media \(max-width: 1023px\)[\s\S]*cx-atmos-ridge/);
  assert.match(css, /\.cx-atmos-ridge\.ridge-far[\s\S]*height: 28vh/);
});

// Conversion helper behaviour with a minimal browser stub.
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
};
const ads = await import('../client/src/lib/adsConversion.js');
await t('local dedupe marker remembers a tracked transaction', () => {
  assert.equal(ads.hasTrackedLocally('SMM-ABC'), false);
  ads.markTrackedLocally('SMM-ABC');
  assert.equal(ads.hasTrackedLocally('SMM-ABC'), true);
});
await t('conversion helper skips when not configured or invalid', () => {
  assert.equal(ads.firePurchaseConversion({ id: '', label: 'L', value: 1, currency: 'USD', transactionId: 'SMM-1' }), false);
  assert.equal(ads.firePurchaseConversion({ id: 'AW-1', label: '', value: 1, currency: 'USD', transactionId: 'SMM-1' }), false);
  assert.equal(ads.firePurchaseConversion({ id: 'AW-1', label: 'L', value: 0, currency: 'USD', transactionId: 'SMM-1' }), false);
  assert.equal(ads.firePurchaseConversion({ id: 'AW-1', label: 'L', value: 1, currency: 'BTC', transactionId: 'SMM-1' }), false);
});
await t('conversion helper passes value, currency, unique id and loads the tag once', () => {
  const appended = [];
  const dataLayer = [];
  globalThis.window = { dataLayer };
  globalThis.document = {
    querySelector: () => appended[0] || null,
    createElement: () => ({ dataset: {} }),
    head: { appendChild: (s) => appended.push(s) },
  };
  const ok = ads.firePurchaseConversion({ id: 'AW-TEST123', label: 'LBL', value: '0.0045', currency: 'USD', transactionId: 'SMM-ABC' });
  assert.equal(ok, true);
  assert.equal(appended.length, 1);
  assert.match(appended[0].src, /googletagmanager\.com\/gtag\/js\?id=AW-TEST123/);
  const ev = dataLayer.map((a) => Array.from(a)).find((a) => a[0] === 'event' && a[1] === 'conversion');
  assert.ok(ev, 'conversion event pushed');
  assert.equal(ev[2].send_to, 'AW-TEST123/LBL');
  assert.equal(ev[2].value, 0.0045);
  assert.equal(ev[2].currency, 'USD');
  assert.equal(ev[2].transaction_id, 'SMM-ABC');
  ads.firePurchaseConversion({ id: 'AW-TEST123', label: 'LBL', value: 2, currency: 'INR', transactionId: 'SMM-DEF' });
  assert.equal(appended.length, 1, 'tag script not duplicated');
});

console.log(`\nsuccess client tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
