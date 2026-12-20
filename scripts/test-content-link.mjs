// Pasted-link validation for Creator Studio (pure function, no network).
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { contentLinkFor } = await import(path.join(ROOT, 'client/src/lib/contentLink.js'));
let pass = 0, fail = 0;
const t = (n, f) => { try { f(); pass++; console.log('  PASS  ' + n); } catch (e) { fail++; console.log('  FAIL  ' + n + '\n        ' + e.message); } };
t('instagram post/reel links accepted, hash stripped', () => {
  assert.ok(contentLinkFor('instagram', 'https://www.instagram.com/p/Cabc123_x/'));
  assert.ok(contentLinkFor('instagram', 'https://instagram.com/reel/Cabc123/?igsh=1#x'));
  assert.ok(contentLinkFor('instagram', 'https://www.instagram.com/someone/reel/Cabc123/'));
  assert.ok(!contentLinkFor('instagram', 'https://www.instagram.com/p/Cabc123/').includes('#'));
});
t('instagram profile, other sites and junk rejected', () => {
  assert.strictEqual(contentLinkFor('instagram', 'https://instagram.com/someone'), null);
  assert.strictEqual(contentLinkFor('instagram', 'https://evil.com/p/abc'), null);
  assert.strictEqual(contentLinkFor('instagram', 'javascript:alert(1)'), null);
  assert.strictEqual(contentLinkFor('instagram', 'abc'), null);
  assert.strictEqual(contentLinkFor('instagram', 'https://instagram.com.evil.com/p/abc'), null);
});
t('tiktok video + short links accepted, profile rejected', () => {
  assert.ok(contentLinkFor('tiktok', 'https://www.tiktok.com/@user/video/7300000000000000000'));
  assert.ok(contentLinkFor('tiktok', 'https://vm.tiktok.com/ZMabc123/'));
  assert.strictEqual(contentLinkFor('tiktok', 'https://www.tiktok.com/@user'), null);
});
t('youtube watch/shorts/youtu.be accepted, channel rejected', () => {
  assert.ok(contentLinkFor('youtube', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
  assert.ok(contentLinkFor('youtube', 'https://youtube.com/shorts/dQw4w9WgXcQ'));
  assert.ok(contentLinkFor('youtube', 'https://youtu.be/dQw4w9WgXcQ'));
  assert.strictEqual(contentLinkFor('youtube', 'https://www.youtube.com/@channel'), null);
  assert.strictEqual(contentLinkFor('youtube', 'https://www.youtube.com/watch'), null);
});
t('a link for one platform is rejected on another', () => {
  assert.strictEqual(contentLinkFor('tiktok', 'https://www.instagram.com/p/abc123/'), null);
});
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
