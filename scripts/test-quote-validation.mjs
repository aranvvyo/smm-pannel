// Quote input validation — a missing or malformed service id must be refused
// with a clean BAD_SERVICE error, never a database driver message.
// Usage: node scripts/test-quote-validation.mjs
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'instasmm-quote-val-'));
process.env.SMM_TEST = '1';
process.env.DB_FILE = path.join(dir, 'quote.db');
process.env.ADMIN_EMAIL_1 = 'qv-admin@test.dev';
process.env.ADMIN_PASSWORD_1 = 'qv-admin-pass-123';
process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });

const { quoteOrder } = await import('../server/lib/orderRouter.js');
await import('../server/db.js');

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); pass++; console.log(`  PASS  ${name}`); }
  catch (e) { fail++; console.log(`  FAIL  ${name}\n        ${e.message}`); }
};

for (const bad of [undefined, null, '', 'abc', 0, -3, 1.5, NaN, {}, []]) {
  t(`rejects ${JSON.stringify(bad)} with a clean BAD_SERVICE error`, () => {
    let err;
    try { quoteOrder({ serviceId: bad, quantity: 1000 }); } catch (e) { err = e; }
    assert.ok(err, 'must throw');
    assert.strictEqual(err.code, 'BAD_SERVICE');
    assert.strictEqual(err.message, 'Choose a service to get a price.');
    assert.ok(!/SQLite|bound|parameter/i.test(err.message), 'must not leak driver detail');
  });
}

t('an unknown but well-formed id is refused as unavailable', () => {
  let err;
  try { quoteOrder({ serviceId: 999999, quantity: 1000 }); } catch (e) { err = e; }
  assert.ok(err, 'must throw');
  assert.strictEqual(err.code, 'BAD_SERVICE');
  assert.ok(!/SQLite|bound|parameter/i.test(err.message), 'must not leak driver detail');
});

console.log(`\nquote validation: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
