// Read-only comparison of supplier cost across providers, grouped by sector
// (for example "Instagram Followers"). It never changes a price or a service.
const PLATFORMS = [
  ['Instagram', /instagram|\big\b|insta\b/i], ['YouTube', /youtube|\byt\b/i], ['TikTok', /tiktok|tik tok/i],
  ['Facebook', /facebook|\bfb\b/i], ['Twitter / X', /twitter|\bx\b\s|tweet/i], ['Telegram', /telegram/i],
  ['Spotify', /spotify/i], ['LinkedIn', /linkedin/i], ['Threads', /threads/i], ['Snapchat', /snapchat/i],
];
// Order matters: the most specific sector first.
const SECTORS = [
  ['Story Views', /stor(y|ies)[^a-z]*(view|watch)|(view|watch)[^a-z]*stor(y|ies)/i],
  ['Story Likes', /stor(y|ies)[^a-z]*like|like[^a-z]*stor(y|ies)/i],
  ['Comments', /comment/i],
  ['Followers', /follower|subscriber|member|fans?\b/i],
  ['Likes', /\blikes?\b|hearts?\b/i],
  ['Views', /\bviews?\b|plays?\b|watch ?(time|hours)|impression|reach/i],
  ['Shares', /\bshares?\b|reposts?\b|retweet/i],
  ['Saves', /\bsaves?\b/i],
];

export function classifySector(serviceName, categoryName = '') {
  const text = `${categoryName} ${serviceName}`;
  const plat = PLATFORMS.find(([, re]) => re.test(text));
  const sec = SECTORS.find(([, re]) => re.test(text));
  if (!plat || !sec) return null;
  return { platform: plat[0], sector: sec[0], key: `${plat[0]} ${sec[0]}` };
}

// rows: { id, name, category, provider_id, provider_name, cost_inr, admin_rate, min, max, refill, quality, type }
export function compareSectors(rows, { top = 5 } = {}) {
  const groups = new Map();
  let unclassified = 0; let noCost = 0;
  for (const r of rows) {
    const c = classifySector(r.name, r.category);
    if (!c) { unclassified += 1; continue; }
    const cost = r.cost_inr === null || r.cost_inr === undefined ? null : Number(r.cost_inr);
    if (cost === null || !Number.isFinite(cost) || cost <= 0) { noCost += 1; continue; }
    if (!groups.has(c.key)) groups.set(c.key, { ...c, options: [] });
    groups.get(c.key).options.push({
      service_id: r.id, name: r.name, provider_id: r.provider_id, provider: r.provider_name,
      cost_inr: cost, sell_inr: Number(r.admin_rate), min: r.min, max: r.max,
      refill: Boolean(r.refill), quality: r.quality || null,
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
      key: g.key, platform: g.platform, sector: g.sector,
      services: g.options.length, providers: providers.size,
      cheapest, cheapest_refill: refillBest && refillBest !== cheapest ? refillBest : null,
      spread_pct: priciest.cost_inr > 0 ? Math.round((1 - cheapest.cost_inr / priciest.cost_inr) * 100) : 0,
      per_provider: perProvider.slice(0, top),
      // Margin on the cheapest option at its current selling rate; null if it would sell at a loss.
      margin_pct: cheapest.sell_inr > 0 ? Math.round(((cheapest.sell_inr - cheapest.cost_inr) / cheapest.sell_inr) * 1000) / 10 : null,
    });
  }
  out.sort((a, b) => a.platform.localeCompare(b.platform) || a.sector.localeCompare(b.sector));
  return { sectors: out, skipped: { unclassified, no_cost: noCost } };
}
