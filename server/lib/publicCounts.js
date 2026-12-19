// ---------------------------------------------------------------------------
// Independent public-count check (YouTube only, official Data API v3).
// Reads the CURRENT public number (views / likes / subscribers / comments) from
// YouTube itself, never from the fulfilment source. Shown to customers as
// "Current count". It is only fetched when YOUTUBE_API_KEY is configured, in
// batches of up to 50 ids per request (1 quota unit), and never on a customer
// page view. Instagram and TikTok have no official public-count API, so nothing
// is fetched for them (and nothing is invented).
// ---------------------------------------------------------------------------
const API = 'https://www.googleapis.com/youtube/v3';
const ID = /^[A-Za-z0-9_-]{11}$/;

export function parseYouTubeTarget(link) {
  let u;
  try { u = new URL(String(link || '').trim()); } catch { return null; }
  const host = u.hostname.replace(/^www\.|^m\./, '');
  if (host === 'youtu.be') { const id = u.pathname.slice(1).split('/')[0]; return ID.test(id) ? { kind: 'video', id } : null; }
  if (host !== 'youtube.com' && host !== 'music.youtube.com') return null;
  if (u.pathname === '/watch') { const id = u.searchParams.get('v'); return ID.test(id || '') ? { kind: 'video', id } : null; }
  const m = u.pathname.match(/^\/(shorts|live|embed)\/([A-Za-z0-9_-]{11})/);
  if (m) return { kind: 'video', id: m[2] };
  const c = u.pathname.match(/^\/channel\/(UC[A-Za-z0-9_-]{22})/);
  if (c) return { kind: 'channel', id: c[1] };
  return null; // @handles etc. need an extra lookup; not guessed
}

/** Which public metric a service delivers, from its name. null = unknown, so nothing is shown. */
export function metricForService(name, kind) {
  const n = String(name || '').toLowerCase();
  if (kind === 'channel') return /subscri/.test(n) ? 'subscriberCount' : null;
  if (/subscri|comment|share|watch ?time|retention|follow/.test(n)) return /comment/.test(n) ? 'commentCount' : null;
  if (/like/.test(n)) return 'likeCount';
  if (/view/.test(n)) return 'viewCount';
  return null;
}

/** items: [{ kind, id }] -> Map("kind:id" -> stats object). Throws on HTTP/API failure. */
export async function fetchYouTubeStats(items, key, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const out = new Map();
  for (const kind of ['video', 'channel']) {
    const ids = [...new Set(items.filter((i) => i.kind === kind).map((i) => i.id))];
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const url = `${API}/${kind === 'video' ? 'videos' : 'channels'}?part=statistics&id=${chunk.join(',')}&key=${encodeURIComponent(key)}`;
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
      let res;
      try { res = await fetchImpl(url, { signal: ctl.signal }); } finally { clearTimeout(t); }
      if (!res.ok) throw Object.assign(new Error(`youtube http ${res.status}`), { status: res.status });
      const body = await res.json();
      for (const it of body.items || []) out.set(`${kind}:${it.id}`, it.statistics || {});
    }
  }
  return out;
}

/** Refresh public_count for active YouTube orders. Cheap: skipped without a key, throttled per order. */
export async function refreshPublicCounts(db, { key = process.env.YOUTUBE_API_KEY, now = Date.now(), fetchImpl, minAgeMs = 5 * 60_000 } = {}) {
  if (!key) return 0;
  const rows = db.prepare(
    `SELECT o.id, o.link, s.name AS service_name FROM orders o LEFT JOIN services s ON s.id=o.service_id
     WHERE o.status IN ('PENDING','IN_PROGRESS') AND (o.public_count_at IS NULL OR o.public_count_at <= ?) LIMIT 200`).all(now - minAgeMs);
  const todo = [];
  for (const r of rows) {
    const tgt = parseYouTubeTarget(r.link); if (!tgt) continue;
    const metric = metricForService(r.service_name, tgt.kind); if (!metric) continue;
    todo.push({ id: r.id, tgt, metric });
  }
  if (!todo.length) return 0;
  let stats;
  try { stats = await fetchYouTubeStats(todo.map((x) => x.tgt), key, { fetchImpl }); }
  catch (e) { console.error('[instasmm] public count check failed:', String(e.message).slice(0, 80)); return 0; }
  let n = 0;
  for (const x of todo) {
    const raw = stats.get(`${x.tgt.kind}:${x.tgt.id}`)?.[x.metric];
    const v = raw === undefined ? NaN : Number(raw);
    if (!Number.isFinite(v) || v < 0) continue; // hidden counts / missing: store nothing
    db.prepare('UPDATE orders SET public_count=?, public_count_at=? WHERE id=?').run(Math.round(v), now, x.id); n++;
  }
  return n;
}
