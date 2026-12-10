// Order links shown to customers and admins: only web links become clickable.
// Run: node scripts/test-safe-link.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The module has no imports beyond JSX-free code in its helper, so it can be loaded directly
// after stripping the React component (which needs React and is not used here).
const src = readFileSync(path.join(ROOT, 'client', 'src', 'lib', 'safeLink.jsx'), 'utf8')
  .split('// Renders the customer')[0];
const { safeLinkHref } = await import('data:text/javascript,' + encodeURIComponent(src));

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); }
};

t('a full https link is kept', () => {
  assert.equal(safeLinkHref('https://www.instagram.com/p/abc123/'), 'https://www.instagram.com/p/abc123/');
});
t('a bare domain gets https:// added', () => {
  assert.equal(safeLinkHref('instagram.com/p/abc123'), 'https://instagram.com/p/abc123');
});
t('surrounding spaces are trimmed', () => {
  assert.equal(safeLinkHref('  https://example.com/x  '), 'https://example.com/x');
});
t('javascript:, data: and other schemes are never clickable', () => {
  for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,hi', 'ftp://example.com/x', 'file:///etc/passwd']) {
    assert.equal(safeLinkHref(bad), null, bad);
  }
});
t('a username or free text is not turned into a link', () => {
  for (const v of ['@someone', 'someone', 'my profile name', 'https://exa mple.com', '']) {
    assert.equal(safeLinkHref(v), null, JSON.stringify(v));
  }
});
t('an extremely long value is not clickable', () => {
  assert.equal(safeLinkHref('https://example.com/' + 'a'.repeat(2000)), null);
});

console.log(`\nOrder links: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
