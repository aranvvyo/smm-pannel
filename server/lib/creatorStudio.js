// ---------------------------------------------------------------------------
// Creator Studio — connected social profiles and cached content.
//
// Design rules:
//  * No social passwords, ever. A connection is a public @handle / URL only.
//  * No fabricated metrics. When a platform (or this deployment) cannot expose
//    a value, it is stored as null and shown as "Unavailable" by the client.
//  * Two data sources, one shape:
//      - ScrapeCreators (SCRAPECREATORS_API_KEY) for public Instagram, TikTok
//        and YouTube profiles, posts, thumbnails and engagement.
//      - Official APIs where they add value: YouTube Data API v3 and the
//        Instagram Graph API (business discovery) for an authorized account.
//  * Fetches are cached (15 minutes) and only run on connect, refresh, a stale
//    read, or an explicit "load older posts". No background polling loop.
//  * Per-customer rate limits, one in-flight sync per customer+platform, timeouts,
//    retries and stale-cache fallback keep provider credits and platform limits
//    under control.
//  * Every failure keeps the previous snapshot and records a truthful status.
// ---------------------------------------------------------------------------

import { getJson, numberOrNull } from './studioHttp.js';
import {
  providerAvailable, providerKey,
  fetchInstagram as scInstagram,
  fetchTikTok as scTikTok,
  fetchYouTube as scYouTube,
} from './studioScrapeCreators.js';

export const PLATFORMS = Object.freeze({
  instagram: { label: 'Instagram', base: 'https://www.instagram.com/', handle: /^[A-Za-z0-9._]{1,30}$/ },
  tiktok: { label: 'TikTok', base: 'https://www.tiktok.com/@', handle: /^[A-Za-z0-9._]{1,24}$/ },
  youtube: { label: 'YouTube', base: 'https://www.youtube.com/@', handle: /^[A-Za-z0-9._-]{2,60}$/ },
});

const CACHE_MS = 15 * 60 * 1000;
const MAX_ITEMS = 120;          // hard cap per connection
const REFRESH_GUARD_MS = 15_000; // ignore a forced refresh right after a sync

// One in-flight sync per customer and platform. Two clicks, or a double-submit
// from two tabs, share the same platform request and the same DB write.
const inflight = new Map();

// Small in-memory limiter. It protects provider credits from a single customer
// hammering Connect/Refresh. It is per process, which is enough for this app.
const limits = new Map();
export function takeToken(userId, kind, max, windowMs) {
  const key = `${kind}:${userId}`;
  const now = Date.now();
  const hits = (limits.get(key) || []).filter((t) => now - t < windowMs);
  if (hits.length >= max) {
    const e = new Error('Too many profile requests. Wait a few minutes and try again.');
    e.code = 'RATE_LIMITED';
    throw e;
  }
  hits.push(now);
  limits.set(key, hits);
  return true;
}

export function platformAvailable(platform) {
  if (providerAvailable()) return true;
  if (platform === 'youtube') return Boolean(String(process.env.YOUTUBE_API_KEY || '').trim());
  if (platform === 'instagram') {
    return Boolean(String(process.env.INSTAGRAM_ACCESS_TOKEN || '').trim()
      && String(process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID || '').trim());
  }
  return false;
}

export function platformSource(platform) {
  if (providerAvailable()) return 'scrapecreators';
  if (platform === 'youtube' && String(process.env.YOUTUBE_API_KEY || '').trim()) return 'youtube_api';
  if (platform === 'instagram' && String(process.env.INSTAGRAM_ACCESS_TOKEN || '').trim()
    && String(process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID || '').trim()) return 'instagram_graph';
  return null;
}

// Accept "@name", "name", or a profile URL for the given platform.
export function normalizeHandle(platform, raw) {
  const cfg = PLATFORMS[platform];
  if (!cfg) { const e = new Error('Unsupported platform.'); e.code = 'BAD_PLATFORM'; throw e; }
  let value = String(raw || '').trim();
  if (!value) { const e = new Error('Enter a username or profile URL.'); e.code = 'BAD_HANDLE'; throw e; }
  // Accept a full URL, or a bare "instagram.com/name" style URL.
  const looksLikeUrl = /^https?:\/\//i.test(value)
    || /^(www\.)?(instagram\.com|tiktok\.com|youtube\.com|m\.youtube\.com|youtu\.be)\//i.test(value);
  if (looksLikeUrl) {
    let u;
    try { u = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`); } catch { const e = new Error('That profile URL is not valid.'); e.code = 'BAD_HANDLE'; throw e; }
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    const hosts = {
      instagram: ['instagram.com'],
      tiktok: ['tiktok.com'],
      youtube: ['youtube.com', 'youtu.be', 'm.youtube.com'],
    }[platform];
    if (!hosts.includes(host)) { const e = new Error(`That is not a ${cfg.label} URL.`); e.code = 'BAD_HANDLE'; throw e; }
    const parts = u.pathname.split('/').filter(Boolean);
    if (!parts.length) { const e = new Error('Use your profile URL, not the home page.'); e.code = 'BAD_HANDLE'; throw e; }
    if (platform === 'tiktok') {
      if (!parts[0].startsWith('@')) { const e = new Error('Use a TikTok profile URL, like tiktok.com/@yourname.'); e.code = 'BAD_HANDLE'; throw e; }
      value = parts[0].replace(/^@/, '');
    } else if (platform === 'youtube') {
      // /channel/UC…, /c/name, /user/name and /@name are all profile URLs.
      if (parts[0] === 'channel' && parts[1]) value = `channel:${parts[1]}`;
      else if (['c', 'user'].includes(parts[0]) && parts[1]) value = parts[1];
      else if (parts[0].startsWith('@')) value = parts[0].replace(/^@/, '');
      else { const e = new Error('Use a YouTube channel URL, like youtube.com/@yourname.'); e.code = 'BAD_HANDLE'; throw e; }
    } else {
      // Post, Reel and story URLs are not a profile. Refuse them clearly.
      if (['p', 'reel', 'reels', 'tv', 'explore', 'stories', 'accounts'].includes(parts[0].toLowerCase())) {
        const e = new Error('That is a post link, not a profile. Use your Instagram profile URL.'); e.code = 'BAD_HANDLE'; throw e;
      }
      value = parts[0];
    }
  }
  value = value.replace(/^@/, '').trim();
  // YouTube "channel/UC…" URLs are stored as the id behind a marker.
  if (platform === 'youtube' && !value.startsWith('channel:') && /^UC[\w-]{20,}$/.test(value)) value = `channel:${value}`;
  const check = value.startsWith('channel:') ? value.slice(8) : value;
  if (!cfg.handle.test(check)) {
    const e = new Error(`Enter a valid ${cfg.label} username.`); e.code = 'BAD_HANDLE'; throw e;
  }
  return value;
}

export function profileUrl(platform, handle) {
  const cfg = PLATFORMS[platform];
  if (platform === 'youtube' && handle.startsWith('channel:')) {
    return `https://www.youtube.com/channel/${handle.slice(8)}`;
  }
  return `${cfg.base}${handle}`;
}

// ---------------------------------------------------------------- YouTube ---
// Official YouTube Data API v3. Used when YOUTUBE_API_KEY is set and the
// ScrapeCreators key is absent (or the provider call fails).
async function fetchYouTubeOfficial(handle, cursor) {
  const key = String(process.env.YOUTUBE_API_KEY || '').trim();
  if (!key) {
    return { ok: false, code: 'NOT_CONFIGURED', message: 'YouTube profile access needs a data provider key on the server. Ask the site owner to add SCRAPECREATORS_API_KEY or YOUTUBE_API_KEY. You can still boost a YouTube video by pasting its link in New Order.' };
  }
  const base = 'https://www.googleapis.com/youtube/v3';
  let channel;
  if (handle.startsWith('channel:')) {
    const d = await getJson(`${base}/channels?part=snippet,statistics,contentDetails&id=${encodeURIComponent(handle.slice(8))}&key=${key}`);
    channel = d.items?.[0];
  } else {
    const d = await getJson(`${base}/channels?part=snippet,statistics,contentDetails&forHandle=${encodeURIComponent('@' + handle)}&key=${key}`);
    channel = d.items?.[0];
    if (!channel) {
      const s = await getJson(`${base}/search?part=snippet&type=channel&maxResults=1&q=${encodeURIComponent(handle)}&key=${key}`);
      const id = s.items?.[0]?.id?.channelId;
      if (id) {
        const c = await getJson(`${base}/channels?part=snippet,statistics,contentDetails&id=${id}&key=${key}`);
        channel = c.items?.[0];
      }
    }
  }
  if (!channel) { const e = new Error('Channel not found.'); e.code = 'NOT_FOUND'; throw e; }
  const stats = channel.statistics || {};
  const profile = {
    platform: 'youtube',
    handle: channel.snippet?.customUrl || handle,
    displayName: channel.snippet?.title || handle,
    avatarUrl: channel.snippet?.thumbnails?.high?.url || channel.snippet?.thumbnails?.default?.url || null,
    profileUrl: `https://www.youtube.com/channel/${channel.id}`,
    bio: channel.snippet?.description || null,
    metrics: {
      followers: numberOrNull(stats.subscriberCount),
      following: null,
      posts: numberOrNull(stats.videoCount),
      views: numberOrNull(stats.viewCount),
      likes: null,
    },
  };
  const items = [];
  let nextCursor = null;
  const uploads = channel.contentDetails?.relatedPlaylists?.uploads;
  if (uploads) {
    const pl = await getJson(`${base}/playlistItems?part=snippet,contentDetails&maxResults=24&playlistId=${uploads}${cursor ? `&pageToken=${encodeURIComponent(cursor)}` : ''}&key=${key}`);
    const ids = (pl.items || []).map((x) => x.contentDetails?.videoId).filter(Boolean);
    if (ids.length) {
      const vids = await getJson(`${base}/videos?part=snippet,statistics,contentDetails&id=${ids.join(',')}&key=${key}`);
      for (const v of vids.items || []) {
        items.push({
          id: v.id,
          type: v.snippet?.liveBroadcastContent === 'live' ? 'Live' : 'Video',
          caption: v.snippet?.title || '',
          url: `https://www.youtube.com/watch?v=${v.id}`,
          thumbnail: v.snippet?.thumbnails?.medium?.url || v.snippet?.thumbnails?.default?.url || null,
          publishedAt: v.snippet?.publishedAt || null,
          views: numberOrNull(v.statistics?.viewCount),
          likes: numberOrNull(v.statistics?.likeCount),
          comments: numberOrNull(v.statistics?.commentCount),
        });
      }
    }
    nextCursor = pl.nextPageToken || null;
  }
  return { ok: true, profile, items, nextCursor, hasMore: Boolean(nextCursor) };
}

// -------------------------------------------------------------- Instagram ---
// Official Graph API (business discovery) for an authorized business account.
async function fetchInstagramGraph(handle) {
  const token = String(process.env.INSTAGRAM_ACCESS_TOKEN || '').trim();
  const businessId = String(process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID || '').trim();
  if (!token || !businessId) {
    return {
      ok: false,
      code: 'NOT_CONFIGURED',
      message: 'Instagram profile access needs a data provider key on the server (SCRAPECREATORS_API_KEY) or Graph API credentials (INSTAGRAM_ACCESS_TOKEN and INSTAGRAM_BUSINESS_ACCOUNT_ID). Until then, metrics and posts stay Unavailable. You can boost a post by pasting its link in New Order.',
    };
  }
  const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(businessId)}?fields=business_discovery.username(${encodeURIComponent(handle)}){followers_count,follows_count,media_count,profile_picture_url,media{id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count}}&access_token=${encodeURIComponent(token)}`;
  const d = await getJson(url);
  const b = d.business_discovery;
  if (!b) { const e = new Error('Profile not found.'); e.code = 'NOT_FOUND'; throw e; }
  const profile = {
    platform: 'instagram',
    handle,
    displayName: b.username || handle,
    avatarUrl: b.profile_picture_url || null,
    profileUrl: `https://www.instagram.com/${handle}/`,
    bio: null,
    metrics: {
      followers: numberOrNull(b.followers_count),
      following: numberOrNull(b.follows_count),
      posts: numberOrNull(b.media_count),
      views: null,
      likes: null,
    },
  };
  const items = (b.media?.data || []).slice(0, 24).map((m) => ({
    id: m.id,
    type: m.media_type === 'VIDEO' ? 'Reel' : m.media_type === 'CAROUSEL_ALBUM' ? 'Carousel' : 'Post',
    caption: m.caption || '',
    url: m.permalink,
    thumbnail: m.thumbnail_url || m.media_url || null,
    publishedAt: m.timestamp || null,
    views: null,
    likes: numberOrNull(m.like_count),
    comments: numberOrNull(m.comments_count),
  }));
  return { ok: true, profile, items, nextCursor: null, hasMore: false };
}

async function fetchFromPlatform(platform, handle, cursor) {
  try {
    let result;
    if (platform === 'youtube') {
      result = providerAvailable()
        ? await scYouTube(handle, cursor)
        : await fetchYouTubeOfficial(handle, cursor);
      // A provider failure must not hide a working official key.
      if (!result) throw Object.assign(new Error('empty provider result'), { code: 'PROVIDER' });
    } else if (platform === 'instagram') {
      result = providerAvailable() ? await scInstagram(handle, cursor) : await fetchInstagramGraph(handle);
    } else {
      if (!providerAvailable()) {
        return {
          ok: false,
          code: 'NOT_CONFIGURED',
          message: 'TikTok profile access needs a data provider key on the server (SCRAPECREATORS_API_KEY). Until then the connection is saved and metrics stay Unavailable. You can boost a TikTok video by pasting its link in New Order.',
        };
      }
      result = await scTikTok(handle, cursor);
    }
    return { ok: true, ...result };
  } catch (e) {
    if (e.code === 'NOT_CONFIGURED') return { ok: false, code: 'NOT_CONFIGURED', message: e.message };
    if (e.code === 'RATE_LIMIT') return { ok: false, code: 'RATE_LIMIT', message: 'The data provider is rate-limiting requests. Cached data stays visible; try Refresh again in a few minutes.' };
    if (e.code === 'AUTH') return { ok: false, code: 'AUTH', message: 'The data provider rejected the server API key. Ask the site owner to check SCRAPECREATORS_API_KEY. Cached data stays visible.' };
    if (e.code === 'CREDITS') return { ok: false, code: 'CREDITS', message: 'The data provider credit balance is empty. Ask the site owner to top up SCRAPECREATORS credits. Cached data stays visible.' };
    if (e.code === 'NOT_FOUND') return { ok: false, code: 'NOT_FOUND', message: 'No profile was found for that username. Check the spelling or profile URL.' };
    if (e.code === 'PRIVATE') return { ok: false, code: 'PRIVATE', message: 'This profile is private, so its posts and metrics are not public. You can still boost a public post link in New Order.' };
    if (e.code === 'TIMEOUT') return { ok: false, code: 'UNAVAILABLE', message: 'The data provider took too long to answer. Cached data stays visible; try Refresh later.' };
    return { ok: false, code: 'UNAVAILABLE', message: 'The data provider did not answer. Cached data stays visible; try Refresh later.' };
  }
}

// content_json holds { items, nextCursor, hasMore }. Older rows hold a bare
// array; both shapes are accepted so an upgrade needs no migration.
function readContent(row) {
  if (!row?.content_json) return { items: [], nextCursor: null, hasMore: false };
  try {
    const parsed = JSON.parse(row.content_json);
    if (Array.isArray(parsed)) return { items: parsed, nextCursor: null, hasMore: false };
    return {
      items: Array.isArray(parsed?.items) ? parsed.items : [],
      nextCursor: parsed?.nextCursor || null,
      hasMore: Boolean(parsed?.hasMore && parsed?.nextCursor),
    };
  } catch { return { items: [], nextCursor: null, hasMore: false }; }
}

function mergeItems(current, incoming) {
  const seen = new Set();
  const out = [];
  for (const item of [...current, ...incoming]) {
    const id = String(item?.id || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(item);
  }
  return out.slice(0, MAX_ITEMS);
}

export function serializeAccount(row, includeContent = false) {
  if (!row) return null;
  const content = readContent(row);
  const out = {
    platform: row.platform,
    handle: row.handle,
    status: row.status,
    profileUrl: row.profile_url,
    profile: safeJson(row.snapshot_json),
    items: includeContent ? content.items : undefined,
    hasMore: includeContent ? Boolean(content.hasMore) : undefined,
    source: row.last_error && row.status !== 'connected' ? null : platformSource(row.platform),
    lastSyncedAt: row.last_synced_at || null,
    lastError: row.last_error || null,
    stale: row.last_synced_at ? Date.now() - Number(row.last_synced_at) > CACHE_MS : true,
    fresh: Boolean(row.last_synced_at) && Date.now() - Number(row.last_synced_at) <= CACHE_MS,
    limitNotice: row.last_error && row.status !== 'connected' ? row.last_error : null,
  };
  return out;
}

function safeJson(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

// Connect or update one platform connection for a user. Always scoped by
// user_id: one customer can never read or replace another customer's rows.
export async function connectAccount(db, user, platform, rawHandle) {
  const handle = normalizeHandle(platform, rawHandle);
  const now = Date.now();
  const existing = db.prepare('SELECT * FROM social_accounts WHERE user_id=? AND platform=?').get(user.id, platform);
  const previous = existing ? { ...existing } : null;
  if (existing) {
    db.prepare('UPDATE social_accounts SET handle=?, profile_url=?, status=?, snapshot_json=NULL, content_json=NULL, last_synced_at=0, last_error=NULL, updated_at=? WHERE user_id=? AND platform=?')
      .run(handle, profileUrl(platform, handle), 'connecting', now, user.id, platform);
  } else {
    db.prepare(`INSERT INTO social_accounts (user_id, platform, handle, profile_url, status, snapshot_json, content_json, last_synced_at, last_error, created_at, updated_at)
      VALUES (?,?,?,?,?,NULL,NULL,0,NULL,?,?)`)
      .run(user.id, platform, handle, profileUrl(platform, handle), 'connecting', now, now);
  }
  const account = await syncAccount(db, user, platform, { force: true });
  // 'limited' means the handle is fine but this server cannot read the data yet
  // (no provider key): the connection is saved on purpose.
  if (!account || account.status === 'connected' || account.status === 'limited') return account;

  // A real failure: a typo must not replace a working profile, and a failed
  // first attempt must not leave a dead connection behind.
  const message = account.lastError || 'The profile could not be loaded.';
  if (previous) {
    db.prepare(`UPDATE social_accounts SET handle=?, profile_url=?, status=?, snapshot_json=?, content_json=?, last_synced_at=?, last_error=?, updated_at=? WHERE user_id=? AND platform=?`)
      .run(previous.handle, previous.profile_url, previous.status, previous.snapshot_json, previous.content_json,
        previous.last_synced_at, message, Date.now(), user.id, platform);
  } else {
    db.prepare('DELETE FROM social_accounts WHERE user_id=? AND platform=?').run(user.id, platform);
  }
  const e = new Error(message);
  e.code = account.code || 'STUDIO_CONNECT';
  throw e;
}

// Fetch and cache. A cached snapshot is returned when it is still fresh unless
// the caller asks for a forced refresh. A forced refresh seconds after the last
// sync returns the cache, so a double click never costs two provider calls.
export async function syncAccount(db, user, platform, { force = false } = {}) {
  const key = `${user.id}:${platform}`;
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const row = db.prepare('SELECT * FROM social_accounts WHERE user_id=? AND platform=?').get(user.id, platform);
    if (!row) return null;
    const fresh = row.last_synced_at && Date.now() - Number(row.last_synced_at) < CACHE_MS;
    if (!force && fresh) return serializeAccount(row, true);
    if (force && row.last_synced_at && Date.now() - Number(row.last_synced_at) < REFRESH_GUARD_MS) {
      return serializeAccount(row, true);
    }

    const result = await fetchFromPlatform(platform, row.handle, null);
    const now = Date.now();
    if (result.ok) {
      db.prepare('UPDATE social_accounts SET status=?, snapshot_json=?, content_json=?, last_synced_at=?, last_error=NULL, updated_at=? WHERE user_id=? AND platform=?')
        .run(
          'connected',
          JSON.stringify(result.profile),
          JSON.stringify({ items: mergeItems([], result.items || []), nextCursor: result.nextCursor || null, hasMore: Boolean(result.hasMore) }),
          now, now, user.id, platform
        );
    } else if (result.code === 'NOT_CONFIGURED') {
      // Connection is valid and saved, but this environment cannot read the data.
      db.prepare('UPDATE social_accounts SET status=?, last_error=?, updated_at=? WHERE user_id=? AND platform=?')
        .run('limited', result.message, now, user.id, platform);
    } else {
      const kept = row.snapshot_json;
      db.prepare('UPDATE social_accounts SET status=?, last_error=?, updated_at=?, snapshot_json=? WHERE user_id=? AND platform=?')
        .run(kept ? 'stale' : 'error', result.message, now, kept, user.id, platform);
    }
    const saved = serializeAccount(db.prepare('SELECT * FROM social_accounts WHERE user_id=? AND platform=?').get(user.id, platform), true);
    // Keep the provider code so the route can answer with the right status.
    if (!result.ok) saved.code = result.code;
    return saved;
  })();
  inflight.set(key, job);
  try { return await job; } finally { inflight.delete(key); }
}

// Append the next page of content for a connection. Explicit user action only.
export async function loadMoreContent(db, user, platform) {
  const key = `${user.id}:${platform}:more`;
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const row = db.prepare('SELECT * FROM social_accounts WHERE user_id=? AND platform=?').get(user.id, platform);
    if (!row) return null;
    const content = readContent(row);
    if (!content.hasMore || !content.nextCursor) return serializeAccount(row, true);

    const result = await fetchFromPlatform(platform, row.handle, content.nextCursor);
    const now = Date.now();
    if (!result.ok) {
      // Keep the cached page and report why no new page arrived.
      db.prepare('UPDATE social_accounts SET last_error=?, updated_at=? WHERE user_id=? AND platform=?')
        .run(result.message, now, user.id, platform);
      return serializeAccount(db.prepare('SELECT * FROM social_accounts WHERE user_id=? AND platform=?').get(user.id, platform), true);
    }
    const merged = mergeItems(content.items, result.items || []);
    db.prepare('UPDATE social_accounts SET content_json=?, last_error=NULL, updated_at=? WHERE user_id=? AND platform=?')
      .run(JSON.stringify({ items: merged, nextCursor: result.nextCursor || null, hasMore: Boolean(result.hasMore) }), now, user.id, platform);
    return serializeAccount(db.prepare('SELECT * FROM social_accounts WHERE user_id=? AND platform=?').get(user.id, platform), true);
  })();
  inflight.set(key, job);
  try { return await job; } finally { inflight.delete(key); }
}

export function listAccounts(db, user) {
  const rows = db.prepare('SELECT * FROM social_accounts WHERE user_id=? ORDER BY platform').all(user.id);
  return rows.map((r) => serializeAccount(r, true));
}

export function disconnectAccount(db, user, platform) {
  db.prepare('DELETE FROM social_accounts WHERE user_id=? AND platform=?').run(user.id, platform);
  return true;
}

// Content URL must belong to the connected profile's platform. This stops a
// Creator Studio order from pointing at an unrelated or unsafe link.
export function contentBelongsToPlatform(platform, url) {
  try {
    const u = new URL(String(url));
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (platform === 'instagram') return host === 'instagram.com';
    if (platform === 'tiktok') return host === 'tiktok.com';
    if (platform === 'youtube') return host === 'youtube.com' || host === 'youtu.be';
    return false;
  } catch { return false; }
}

export { providerKey };
