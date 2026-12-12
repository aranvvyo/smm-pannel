// Service search: exact ID first, then ranked keyword matching. No React, no network.
//
// Matching rules
//   - An ID ("6197", "#6197") matches the provider service id or the panel id exactly
//     and ranks first. Digits that appear in a name also match as words.
//   - Each typed word must match something in the service (name, category, type or
//     description). Typing more words narrows the results.
//   - A word matches a whole word in the name, the start of a name word ("follow"
//     finds "followers"), or a name word with one typo for words of 5+ letters
//     ("followrs" finds "followers"). Category and description match more loosely.
//   - Ranking: the whole phrase in the name first, then name word hits, then category,
//     then description. Ties keep the original catalogue order.

const cache = new WeakMap();

const norm = (v) => String(v || '').toLowerCase().replace(/[^\p{L}\p{N}#]+/gu, ' ').trim();
const words = (v) => norm(v).split(/\s+/).filter(Boolean);

function indexOf(s) {
  let idx = cache.get(s);
  if (!idx) {
    idx = {
      name: norm(s.name),
      nameWords: words(s.name),
      catWords: words(s.category_name),
      typeWords: words(s.type),
      desc: norm(s.description),
      descWords: words(s.description),
      id: String(s.provider_service_id ?? ''),
      panelId: String(s.id ?? ''),
    };
    cache.set(s, idx);
  }
  return idx;
}

// Levenshtein distance, capped: returns true only when the distance is at most `max`.
function within(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      rowMin = Math.min(rowMin, cur[j]);
    }
    if (rowMin > max) return false;
    prev = cur;
  }
  return prev[b.length] <= max;
}

// Score one typed word against one service. 0 means no match.
function scoreWord(t, idx) {
  let best = 0;
  for (const w of idx.nameWords) {
    if (w === t) return 3;
    if (t.length >= 2 && w.startsWith(t)) best = Math.max(best, 2.5);
    else if (t.length >= 5 && w.length >= 4 && within(w, t, 1)) best = Math.max(best, 2);
  }
  if (best) return best;
  for (const w of idx.catWords) if (w === t || (t.length >= 2 && w.startsWith(t))) return 1.2;
  for (const w of idx.typeWords) if (w === t || (t.length >= 2 && w.startsWith(t))) return 1;
  if (t.length >= 3 && idx.desc.includes(t)) return 0.6;
  return 0;
}

export function filterServices(services, query) {
  const raw = norm(query);
  if (!raw) return services;

  const tokens = raw.split(/\s+/).filter(Boolean);
  const bare = tokens.length === 1 ? tokens[0].replace(/^#/, '') : '';
  const idToken = /^\d+$/.test(bare) ? bare : null;

  const exact = [];
  const scored = [];
  services.forEach((s, order) => {
    const idx = indexOf(s);
    if (idToken && (idx.id === idToken || idx.panelId === idToken)) { exact.push(s); return; }

    let total = 0;
    for (const t of tokens) {
      const sc = scoreWord(t, idx);
      if (sc === 0) return;          // every typed word must match
      total += sc;
    }
    if (idx.name.includes(raw)) total += 5;   // the whole phrase appears in the name
    scored.push({ s, total, order });
  });

  scored.sort((a, b) => b.total - a.total || a.order - b.order);
  const seen = new Set(exact);
  return [...exact, ...scored.map((x) => x.s).filter((s) => !seen.has(s))];
}
