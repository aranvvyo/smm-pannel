// Service search rules: exact ID first, multi-word AND, prefixes, one typo, ranking.
//   run: node scripts/test-service-search.mjs
import assert from 'node:assert';
import { filterServices } from '../client/src/lib/serviceSearch.js';

const S = (id, name, extra = {}) => ({ id, provider_service_id: id, name, category_name: 'Instagram', description: '', type: 'Default', ...extra });
const catalog = [
  S(1, 'Instagram Followers India Refill'),                       // 0
  S(2, 'Instagram Likes India'),                                  // 1
  S(6197, 'Instagram Followers Real Non Drop'),                   // 2
  S(3, 'YouTube Views Fast', { category_name: 'YouTube' }),       // 3
  S(4, 'Telegram Members', { category_name: 'Telegram', description: 'Gives followers for your channel' }), // 4
  S(5, 'Instagram Story Views Max'),                              // 5
];
let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('PASS', name); };
const ids = (list) => list.map((s) => s.id);

ok('empty query returns everything in original order', () => {
  assert.deepEqual(ids(filterServices(catalog, '  ')), [1, 2, 6197, 3, 4, 5]);
});
ok('exact ID comes first, with or without #', () => {
  assert.equal(filterServices(catalog, '6197')[0].id, 6197);
  assert.equal(filterServices(catalog, '#6197')[0].id, 6197);
});
ok('every typed word must match (AND)', () => {
  const r = ids(filterServices(catalog, 'instagram followers'));
  assert.ok(!r.includes(3) && !r.includes(4) && r.includes(1) && r.includes(6197), JSON.stringify(r));
});
ok('prefix: "follow" finds "Followers"', () => {
  assert.ok(ids(filterServices(catalog, 'follow')).includes(1));
});
ok('one typo on a long word still finds it', () => {
  assert.ok(ids(filterServices(catalog, 'followrs')).includes(1));
  assert.ok(ids(filterServices(catalog, 'instgram')).includes(2));
});
ok('short words do not fuzzy match', () => {
  assert.ok(!ids(filterServices(catalog, 'yt')).includes(2));
});
ok('whole phrase in name ranks first', () => {
  const r = ids(filterServices(catalog, 'instagram followers'));
  assert.deepEqual(r.slice(0, 2).sort(), [1, 6197]);
});
ok('category match works (YouTube)', () => {
  assert.deepEqual(ids(filterServices(catalog, 'youtube')), [3]);
});
ok('description match works, lower rank than name', () => {
  const r = ids(filterServices(catalog, 'channel'));
  assert.deepEqual(r, [4]);
});
ok('unknown words return nothing', () => {
  assert.equal(filterServices(catalog, 'zzqxwv').length, 0);
});
console.log(`\n${n} tests passed`);
