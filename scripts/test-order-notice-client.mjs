// Customer popup rules (client mirror). Run: node scripts/test-order-notice-client.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { blockMessageFor, orderNoticeFor } = await import(path.join(ROOT, 'client', 'src', 'lib', 'orderNotice.js'));

const notice = {
  order_notice: { enabled: true, title: 'Heads up', message: 'Read this first.' },
  refill_block: { enabled: true, message: 'Refill is paused.' },
};
let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); }
};

t('an Instagram follower refill service shows the refill message', () => {
  assert.equal(blockMessageFor({ name: 'Instagram Followers [Refill]', refill: 1 }, notice), 'Refill is paused.');
});
t('other services are not blocked', () => {
  assert.equal(blockMessageFor({ name: 'Instagram Followers', refill: 0 }, notice), '');
  assert.equal(blockMessageFor({ name: 'Instagram Likes', refill: 1 }, notice), '');
  assert.equal(blockMessageFor(null, notice), '');
});
t('the block is off when the admin switches it off', () => {
  const off = { ...notice, refill_block: { enabled: false, message: 'x' } };
  assert.equal(blockMessageFor({ name: 'Instagram Followers [Refill]', refill: 1 }, off), '');
});
t('the pre-order popup shows the admin title and message', () => {
  assert.deepEqual(orderNoticeFor(notice), { title: 'Heads up', message: 'Read this first.' });
});
t('no popup when disabled or empty', () => {
  assert.equal(orderNoticeFor({ order_notice: { enabled: false, message: 'x' } }), null);
  assert.equal(orderNoticeFor({ order_notice: { enabled: true, message: '   ' } }), null);
  assert.equal(orderNoticeFor(null), null);
});
t('a blank title falls back to the default heading', () => {
  assert.equal(orderNoticeFor({ order_notice: { enabled: true, title: '', message: 'Hi' } }).title, 'Please read before you order');
});

console.log(`\norder notice client tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
