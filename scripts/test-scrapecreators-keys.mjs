// Multi-key rotation tests for ScrapeCreators. MOCKED provider: no network.
// Covers failover order, exhaustion, invalid keys, 429 cooldowns, "do not rotate
// on a bad request", concurrency, independent slots and key secrecy.
//
//   run: node scripts/test-scrapecreators-keys.mjs

import assert from 'node:assert/strict';

delete process.env.SCRAPECREATORS_API_KEY;

const {
  configureKeys, resetProviderState, providerGetJson, keysSnapshot, pickKey,
  clearKeyHealth, setKeyEnabledState, setGlobalEnabled, rotationStats, snapshot, EXHAUSTED_COOLDOWN_MS,
} = await import('../server/lib/studioProvider.js');

let passed = 0;
const failed = [];
const t = async (name, fn) => {
  try { await fn(); passed += 1; console.log(`  ok ${name}`); }
  catch (e) { failed.push(name); console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').slice(0, 4).join(' | ')}`); }
};

const KEYS = ['key-a-111111111111', 'key-b-222222222222', 'key-c-333333333333', 'key-d-444444444444', 'key-e-555555555555'];
const setup = (slots = [1, 2, 3, 4, 5]) => {
  resetProviderState();
  setGlobalEnabled(true);
  configureKeys(slots.map((slot) => ({ slot, key: KEYS[slot - 1], enabled: true })));
};
const res = (status, body = {}, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => body,
});
const okBody = { success: true, data: {} };

// A fetch stub that answers per key (from the x-api-key header).
const byKey = (map) => {
  const calls = [];
  const f = async (url, init) => {
    const key = init?.headers?.['x-api-key'];
    calls.push(key);
    const answer = map[key] ?? (() => res(200, okBody));
    return typeof answer === 'function' ? answer() : answer;
  };
  f.calls = calls;
  return f;
};
const url = 'https://api.scrapecreators.com/v1/instagram/profile?handle=x';
const get = (fetchImpl) => providerGetJson(url, { fetchImpl, retries: 0 });

console.log('ScrapeCreators multi-key rotation');

await t('a healthy key 1 serves the request', async () => {
  setup();
  const f = byKey({});
  await get(f);
  assert.deepEqual(f.calls, [KEYS[0]]);
  assert.equal(rotationStats().current, 1);
  assert.equal(rotationStats().failovers, 0);
});

await t('API 1 out of credits -> API 2 is used automatically', async () => {
  setup();
  const f = byKey({ [KEYS[0]]: () => res(402, { message: 'Payment required' }) });
  await get(f);
  assert.deepEqual(f.calls, [KEYS[0], KEYS[1]]);
  assert.equal(rotationStats().current, 2);
  assert.equal(rotationStats().failovers, 1);
  const k1 = keysSnapshot().find((k) => k.slot === 1);
  assert.equal(k1.status, 'exhausted');
  assert.ok(k1.cooldown_until > Date.now(), 'exhausted key gets a cooldown before it is retried');
});

await t('API 1 and 2 exhausted -> API 3', async () => {
  setup();
  const f = byKey({
    [KEYS[0]]: () => res(402), [KEYS[1]]: () => res(402),
  });
  await get(f);
  assert.deepEqual(f.calls, [KEYS[0], KEYS[1], KEYS[2]]);
  assert.equal(rotationStats().current, 3);
});

await t('API 1-4 unavailable -> API 5', async () => {
  setup();
  const f = byKey({
    [KEYS[0]]: () => res(402), [KEYS[1]]: () => res(402), [KEYS[2]]: () => res(402), [KEYS[3]]: () => res(401),
  });
  await get(f);
  assert.deepEqual(f.calls, [KEYS[0], KEYS[1], KEYS[2], KEYS[3], KEYS[4]]);
  assert.equal(rotationStats().current, 5);
});

await t('all five unavailable -> one clean error, no retry storm', async () => {
  setup();
  const f = byKey({
    [KEYS[0]]: () => res(402), [KEYS[1]]: () => res(402), [KEYS[2]]: () => res(402),
    [KEYS[3]]: () => res(401), [KEYS[4]]: () => res(429, {}, { 'retry-after': '30' }),
  });
  await assert.rejects(get(f), (e) => ['RATE_LIMIT', 'ALL_KEYS_UNAVAILABLE'].includes(e.code));
  assert.equal(f.calls.length, 5, `one attempt per key, got ${f.calls.length}`);
});

await t('a key rejoins the rotation after its cooldown ends, and not before', async () => {
  setup();
  const f = byKey({ [KEYS[0]]: () => res(402) });
  await get(f);                              // key 1 exhausted, key 2 used
  assert.equal(rotationStats().current, 2);
  // Inside the cooldown key 1 must not be tried again.
  const before = f.calls.length;
  await get(f);
  assert.equal(f.calls.length, before + 1);
  assert.equal(f.calls.at(-1), KEYS[1]);
  assert.equal(keysSnapshot().find((k) => k.slot === 1).status, 'exhausted');

  // The admin panel test clears the cooldown once the key is verified again.
  clearKeyHealth(1, 'available');
  assert.equal(keysSnapshot().find((k) => k.slot === 1).status, 'available');
  const picked = pickKey(new Set([2, 3, 4, 5]));
  assert.ok(picked, 'a key was chosen');
  assert.equal(picked.slot, 1, 'key 1 is back in the rotation');
});

await t('an exhausted key is never retried before EXHAUSTED_COOLDOWN_MS', async () => {
  setup();
  const f = byKey({ [KEYS[0]]: () => res(402) });
  await get(f);
  const pick = pickKey(new Set([2])); // pretend key 2 is also busy for this request
  assert.notEqual(pick.slot, 1, 'key 1 is still cooling down');
  assert.ok(EXHAUSTED_COOLDOWN_MS >= 60_000);
});

await t('a 401 marks the key invalid and it is not tried again', async () => {
  setup();
  const f = byKey({ [KEYS[0]]: () => res(401) });
  await get(f);
  const usedHeading = f.calls.slice();
  await get(f);
  assert.equal(keysSnapshot().find((k) => k.slot === 1).status, 'invalid');
  assert.equal(f.calls.filter((c) => c === KEYS[0]).length, usedHeading.filter((c) => c === KEYS[0]).length, 'key 1 was not retried');
});

await t('a 429 sets a cooldown from Retry-After', async () => {
  setup();
  const f = byKey({ [KEYS[0]]: () => res(429, {}, { 'retry-after': '45' }) });
  const before = Date.now();
  await get(f);
  const k = keysSnapshot().find((x) => x.slot === 1);
  assert.equal(k.status, 'cooldown');
  assert.ok(k.cooldown_until >= before + 44_000, `cooldown was ${k.cooldown_until - before}ms`);
});

await t('a bad request (404) does not rotate keys', async () => {
  setup();
  const f = byKey({ [KEYS[0]]: () => res(404, { message: 'Profile is unavailable on Instagram' }) });
  await assert.rejects(get(f), (e) => e.code === 'NOT_FOUND');
  assert.equal(f.calls.length, 1, 'only one key was tried');
  assert.equal(rotationStats().current, 1);
  assert.equal(keysSnapshot().find((k) => k.slot === 1).status, 'available');
});

await t('concurrent requests keep one attempt per key and never throw a state error', async () => {
  setup();
  let n = 0;
  const f = async (url, init) => {
    n += 1;
    const key = init?.headers?.['x-api-key'];
    // Every request fails on the first key it sees and succeeds afterwards.
    if (key === KEYS[0] || key === KEYS[1]) return res(402);
    return res(200, okBody);
  };
  const outs = await Promise.all(Array.from({ length: 6 }, () => get(f)));
  assert.equal(outs.length, 6);
  assert.ok(n >= 6 && n <= 18, `calls=${n}`);
  assert.ok(rotationStats().current >= 3);
});

await t('updating one key leaves the other slots untouched', async () => {
  setup();
  const f = byKey({ [KEYS[1]]: () => res(402) });
  await get(f); // key 1 ok
  const before = keysSnapshot();
  configureKeys([
    { slot: 1, key: KEYS[0], enabled: true },
    { slot: 2, key: KEYS[1], enabled: true },
    { slot: 3, key: 'key-c-NEW-NEW-NEW', enabled: true },
    { slot: 4, key: KEYS[3], enabled: true },
    { slot: 5, key: KEYS[4], enabled: true },
  ]);
  const after = keysSnapshot();
  assert.equal(after.find((k) => k.slot === 1).status, before.find((k) => k.slot === 1).status);
  assert.equal(after.find((k) => k.slot === 2).status, before.find((k) => k.slot === 2).status);
  assert.equal(after.find((k) => k.slot === 3).status, 'available');
});

await t('a disabled key is skipped', async () => {
  setup();
  setKeyEnabledState(1, false);
  const f = byKey({});
  await get(f);
  assert.deepEqual(f.calls, [KEYS[1]]);
});

await t('no raw key appears in the runtime snapshot', async () => {
  setup();
  const shown = JSON.stringify(snapshot());
  for (const k of KEYS) assert.equal(shown.includes(k), false, 'snapshot leaked a key');
  assert.ok(!JSON.stringify(keysSnapshot()).includes('key-a'));
});

await t('the global switch stops all keys', async () => {
  setup();
  setGlobalEnabled(false);
  await assert.rejects(get(byKey({})), (e) => e.code === 'NOT_CONFIGURED' || e.code === 'ALL_KEYS_UNAVAILABLE');
  setGlobalEnabled(true);
});

console.log(`\n${passed} passed, ${failed.length} failed`);
if (failed.length) process.exit(1);
