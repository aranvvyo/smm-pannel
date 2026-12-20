// Live Creator Studio check: one connect, one refresh, one load-more per
// platform against the real provider. Needs SCRAPECREATORS_API_KEY in the env.
// Never prints the key. Usage: node scripts/live-creator-studio.mjs [ig] [tiktok] [youtube]

process.env.SCRAPECREATORS_API_KEY ||= '';

const mod = await import('../server/lib/studioScrapeCreators.js');
const { fetchInstagram, fetchTikTok, fetchYouTube } = mod;

if (!process.env.SCRAPECREATORS_API_KEY) {
  console.error('SCRAPECREATORS_API_KEY is not set in this environment.');
  process.exit(2);
}

const targets = {
  instagram: { handle: 'barstoolsports', run: fetchInstagram },
  tiktok: { handle: 'stoolpresidente', run: fetchTikTok },
  youtube: { handle: 'ThePatMcAfeeShow', run: fetchYouTube },
};

const only = process.argv.slice(2).filter((a) => targets[a]);
const names = only.length ? only : Object.keys(targets);

const describe = (item) => ({
  id: item.id,
  type: item.type,
  url: item.url,
  thumbnail: item.thumbnail || null,
  publishedAt: item.publishedAt || null,
  views: item.views,
  likes: item.likes,
  comments: item.comments,
  caption: String(item.caption || '').replace(/\s+/g, ' ').slice(0, 60),
});

const summarize = (label, res) => {
  const items = res.items || [];
  const missing = items.filter((i) => !i.thumbnail);
  console.log(`\n== ${label} ==`);
  console.log(`profile: @${res.profile?.handle || '?'} | ${res.profile?.displayName || '?'}`);
  console.log(`avatar: ${res.profile?.avatarUrl ? 'yes' : 'NO'}`);
  console.log('metrics:', JSON.stringify(res.profile?.metrics || {}));
  console.log(`items: ${items.length} | with thumbnail: ${items.length - missing.length} | no thumbnail: ${missing.length}`);
  console.log(`nextCursor: ${res.nextCursor ? 'yes' : 'none'} | hasMore: ${Boolean(res.hasMore)}`);
  for (const m of missing) console.log(`  NO THUMB: ${m.id} ${m.type} ${m.url}`);
  for (const i of items.slice(0, 2)) console.log('  sample:', JSON.stringify(describe(i)));
  return { items, missing };
};

const all = {};
for (const name of names) {
  const t = targets[name];
  const out = { connect: null, refresh: null, more: null };
  try {
    const first = await t.run(t.handle, null, {});
    out.connect = summarize(`${name} connect`, first);
    const refresh = await t.run(t.handle, null, {});
    out.refresh = summarize(`${name} refresh`, refresh);
    if (first.nextCursor) {
      const more = await t.run(t.handle, first.nextCursor, {});
      out.more = summarize(`${name} load-more`, more);
    } else {
      console.log(`\n== ${name} load-more ==\nskipped: first response had no cursor`);
    }
  } catch (e) {
    console.log(`\n== ${name} FAILED ==\ncode=${e.code || '?'} message=${e.message}`);
    out.error = { code: e.code || null, message: e.message };
  }
  all[name] = out;
}

console.log('\nRESULT_JSON ' + JSON.stringify({
  platforms: Object.fromEntries(Object.entries(all).map(([k, v]) => [k, {
    error: v.error || null,
    connect: v.connect && { count: v.connect.items.length, missing: v.connect.missing.map((i) => i.id) },
    refresh: v.refresh && { count: v.refresh.items.length, missing: v.refresh.missing.map((i) => i.id) },
    more: v.more && { count: v.more.items.length, missing: v.more.missing.map((i) => i.id) },
  }])),
}));
