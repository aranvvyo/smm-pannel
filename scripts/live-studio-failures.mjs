// Live failure-path check for Creator Studio against the real provider.
// Covers: unknown handle, private profile, bad API key — Instagram, TikTok, YouTube.
// Needs SCRAPECREATORS_API_KEY in the env. Never prints the key.
// Usage: node scripts/live-studio-failures.mjs

const { fetchInstagram, fetchTikTok, fetchYouTube } = await import('../server/lib/studioScrapeCreators.js');
const { configureProvider } = await import('../server/lib/studioProvider.js');

const realKey = String(process.env.SCRAPECREATORS_API_KEY || '').trim();
if (!realKey) {
  console.error('SCRAPECREATORS_API_KEY is not set in this environment.');
  process.exit(2);
}

const cases = [
  { label: 'instagram unknown handle', run: fetchInstagram, handle: 'zzzz_no_such_profile_9182' },
  { label: 'instagram private profile', run: fetchInstagram, handle: 'john.doe.1987' },
  { label: 'tiktok unknown handle', run: fetchTikTok, handle: 'zzzz_no_such_profile_9182' },
  { label: 'tiktok private profile', run: fetchTikTok, handle: 'privateaccount9182' },
  { label: 'youtube unknown handle', run: fetchYouTube, handle: 'zzzz_no_such_profile_9182' },
];

const show = (label, result) => {
  if (result.ok) {
    const p = result.profile || {};
    console.log(`${label}: OK  handle=@${p.handle} private=${Boolean(p.private)} items=${(result.items || []).length} metrics=${JSON.stringify(p.metrics || {})}`);
  } else {
    console.log(`${label}: code=${result.code} message=${result.message}`);
  }
};

// The route maps provider errors through this table (creatorStudio.fetchFromPlatform).
const { platformAvailable } = await import('../server/lib/creatorStudio.js');

console.log('== real key ==');
for (const c of cases) {
  try {
    const res = await c.run(c.handle, null, {});
    show(c.label, { ok: true, ...res });
  } catch (e) {
    show(c.label, { ok: false, code: e.code || 'PROVIDER', message: e.message });
  }
}

console.log('\n== bad key ==');
configureProvider({ key: 'not-a-real-scrapecreators-key-0000' });
for (const [label, run, handle] of [
  ['instagram bad key', fetchInstagram, 'barstoolsports'],
  ['tiktok bad key', fetchTikTok, 'stoolpresidente'],
  ['youtube bad key', fetchYouTube, 'ThePatMcAfeeShow'],
]) {
  try {
    await run(handle, null, {});
    console.log(`${label}: UNEXPECTED SUCCESS`);
  } catch (e) {
    console.log(`${label}: code=${e.code || 'PROVIDER'} message=${e.message}`);
  }
}
configureProvider({ key: '' });

console.log('\n== provider availability with a bad key ==');
console.log('platformAvailable(instagram)=', platformAvailable('instagram'), '(key is present, so the route still tries it)');
