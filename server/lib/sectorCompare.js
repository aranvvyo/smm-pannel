// Read-only comparison of supplier cost across providers, grouped by sector
// (for example "Instagram Followers"). It never changes a price or a service.
const PLATFORMS = [
  ['Instagram', /instagram|\big\b|insta\b/i], ['YouTube', /youtube|\byt\b/i], ['TikTok', /tiktok|tik tok/i],
  ['Telegram', /telegram|\btg\b/i], ['Twitter / X', /twitter|\bx\b|tweet/i], ['Facebook', /facebook|\bfb\b/i],
  ['Spotify', /spotify/i], ['LinkedIn', /linkedin/i], ['Threads', /threads/i], ['Snapchat', /snapchat/i],
  ['Discord', /discord/i], ['Twitch', /twitch/i], ['Reddit', /reddit/i], ['Pinterest', /pinterest/i],
  ['SoundCloud', /soundcloud/i], ['Kick', /\bkick\b/i], ['WhatsApp', /whatsapp/i],
];

// Sector lists per platform, in display order. The first matching sector wins, so
// specific ones (story like, comment like, custom comment) come before generic ones.
const S = {
  storyView: ['Story View', /stor(y|ies)[^a-z]*(view|watch)|(view|watch)[^a-z]*stor(y|ies)/i],
  storyLike: ['Story Like', /stor(y|ies)[^a-z]*like|like[^a-z]*stor(y|ies)/i],
  commentLike: ['Comment Like', /comment[^a-z]*(like|upvote|heart)|(like|upvote|heart)[^a-z]*comment/i],
  customComment: ['Custom Comment', /custom[^a-z]*comment|comment[^a-z]*custom/i],
  comment: ['Comments', /comment|repl(y|ies)/i],
  share: ['Share', /\bshares?\b|reposts?\b|retweet|\brt\b/i],
  save: ['Save', /\bsaves?\b|bookmark/i],
  reach: ['Profile Reach', /reach|impression|profile[^a-z]*(visit|view)/i],
  follower: ['Followers', /follower|subscriber|member|fans?\b|\bsub(s)?\b/i],
  like: ['Like', /\blikes?\b|hearts?\b|reaction|upvote/i],
  view: ['View', /\bviews?\b|\bplays?\b|watch|stream|impression/i],
};
const SECTORS = {
  Instagram: [S.storyLike, S.storyView, S.commentLike, S.customComment, S.comment, S.share, S.save, S.reach,
    ['Followers', S.follower[1]], ['Likes', S.like[1]], ['Views', S.view[1]]],
  YouTube: [
    ['Post Like', /(community|post)[^a-z]*like|like[^a-z]*(community|post)/i],
    ['Live Stream View', /(live|stream)[^a-z]*(view|watch|viewer)|(view|watch|viewer)[^a-z]*(live|stream)/i],
    S.commentLike, S.customComment, S.comment, S.share,
    ['Subscribers', /subscriber|\bsubs?\b|member/i], ['Watch Time', /watch[^a-z]*(time|hour)/i],
    ['Video Like', /\blikes?\b/i], ['Views', S.view[1]]],
  TikTok: [['Live Stream View', /(live|stream)/i], S.commentLike, S.customComment, S.comment, S.share, S.save,
    ['Followers', S.follower[1]], ['Likes', S.like[1]], ['Views', S.view[1]]],
  Telegram: [['Premium Members', /premium/i], ['Post Reactions', /reaction/i], ['Poll Votes', /\bvotes?\b|poll/i], S.customComment, S.comment,
    ['Members', S.follower[1]], ['Post Views', S.view[1]]],
  'Twitter / X': [S.commentLike, S.customComment, S.comment, ['Retweets', S.share[1]], ['Poll Votes', /\bvotes?\b|poll/i], S.save,
    ['Followers', S.follower[1]], ['Likes', S.like[1]], ['Views', S.view[1]]],
  Facebook: [['Post Reactions', /reaction/i], S.commentLike, S.customComment, S.comment, S.share,
    ['Group Members', /group[^a-z]*member|member/i], ['Page Likes', /page[^a-z]*like|like[^a-z]*page/i],
    ['Followers', S.follower[1]], ['Post Likes', S.like[1]], ['Views', S.view[1]]],
};
const GENERIC = [S.storyLike, S.storyView, S.commentLike, S.customComment, S.comment, S.share, S.save, S.reach,
  ['Followers', S.follower[1]], ['Likes', S.like[1]], ['Views', S.view[1]]];
const sectorsFor = (plat) => SECTORS[plat] || GENERIC;

export function classifySector(serviceName, categoryName = '') {
  const text = `${categoryName} ${serviceName}`;
  const plat = PLATFORMS.find(([, re]) => re.test(text));
  if (!plat) return null;
  const list = sectorsFor(plat[0]);
  const idx = list.findIndex(([, re]) => re.test(text));
  if (idx < 0) return null;
  return { platform: plat[0], sector: list[idx][0], key: `${plat[0]} ${list[idx][0]}`, order: idx };
}

// rows: { id, name, category, provider_id, provider_name, cost_inr, admin_rate, min, max, refill, quality, type }
export function compareSectors(rows, { top = 5 } = {}) {
  const groups = new Map();
  let unclassified = 0; let noCost = 0; const unmatched = [];
  for (const r of rows) {
    const c = classifySector(r.name, r.category);
    if (!c) { unclassified += 1; if (unmatched.length < 40) unmatched.push(`${r.category} | ${r.name}`); continue; }
    const cost = r.cost_inr === null || r.cost_inr === undefined ? null : Number(r.cost_inr);
    if (cost === null || !Number.isFinite(cost) || cost <= 0) { noCost += 1; continue; }
    if (!groups.has(c.key)) groups.set(c.key, { ...c, options: [] });
    groups.get(c.key).options.push({
      service_id: r.id, name: r.name, provider_id: r.provider_id, provider: r.provider_name,
      cost_inr: cost, sell_inr: Number(r.admin_rate), min: r.min, max: r.max,
      refill: Boolean(r.refill), quality: r.quality || null, estimated: r.cost_source === 'estimated',
    });
  }
  const out = [];
  for (const g of groups.values()) {
    g.options.sort((a, b) => a.cost_inr - b.cost_inr);
    const cheapest = g.options[0];
    const providers = new Set(g.options.map((o) => o.provider_id));
    // Best price per provider, so one provider's many tiers do not crowd out the rest.
    const seen = new Set(); const perProvider = [];
    for (const o of g.options) { if (!seen.has(o.provider_id)) { seen.add(o.provider_id); perProvider.push(o); } }
    const refillBest = g.options.find((o) => o.refill) || null;
    const priciest = g.options[g.options.length - 1];
    out.push({
      key: g.key, platform: g.platform, sector: g.sector, order: g.order,
      services: g.options.length, providers: providers.size,
      cheapest, cheapest_refill: refillBest && refillBest !== cheapest ? refillBest : null,
      spread_pct: priciest.cost_inr > 0 ? Math.round((1 - cheapest.cost_inr / priciest.cost_inr) * 100) : 0,
      per_provider: perProvider.slice(0, top),
      // Margin on the cheapest option at its current selling rate; null if it would sell at a loss.
      margin_pct: cheapest.sell_inr > 0 ? Math.round(((cheapest.sell_inr - cheapest.cost_inr) / cheapest.sell_inr) * 1000) / 10 : null,
    });
  }
  // Platforms that have at least one service also list their remaining sectors as empty,
  // so a gap ("no Instagram Comment Like service at all") is visible.
  const seenPlat = new Set(out.map((o) => o.platform));
  const have = new Set(out.map((o) => o.key));
  for (const plat of seenPlat) {
    sectorsFor(plat).forEach(([name], order) => {
      const key = `${plat} ${name}`;
      if (!have.has(key)) out.push({ key, platform: plat, sector: name, order, services: 0, providers: 0, cheapest: null, cheapest_refill: null, spread_pct: 0, per_provider: [], margin_pct: null });
    });
  }
  const platOrder = PLATFORMS.map(([n]) => n);
  out.sort((a, b) => platOrder.indexOf(a.platform) - platOrder.indexOf(b.platform) || (a.order ?? 0) - (b.order ?? 0));
  return { sectors: out, skipped: { unclassified, no_cost: noCost, unmatched } };
}
