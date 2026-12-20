// ---------------------------------------------------------------------------
// Creator Studio — connected social profiles and cached content.
//
// Design rules:
//  * No social passwords, ever. A connection is a public @handle / URL only.
//  * No fabricated metrics. When a platform (or this deployment) cannot expose
//    a value, it is stored as null and shown as "Unavailable" by the client.
//  * Official endpoints only: YouTube Data API v3 and TikTok oEmbed are used
//    when credentials/access allow. Instagram needs a Graph API access token.
//  * Fetches are cached (15 minutes) and only run on an explicit connect,
//    refresh, or a stale cache read. No background polling loop.
//  * Every failure keeps the previous snapshot and records a truthful status.
// ---------------------------------------------------------------------------

export const PLATFORMS = Object.freeze({
  instagram: { label: 'Instagram', base: 'https://www.instagram.com/', handle: /^[A-Za-z0-9._]{1,30}$/ },
  tiktok: { label: 'TikTok', base: 'https://www.tiktok.com/@', handle: /^[A-Za-z0-9._]{1,24}$/ },
  youtube: { label: 'YouTube', base: 'https://www.youtube.com/@', handle: /^[A-Za-z0-9._-]{2,60}$/ },
});

const CACHE_MS = 15 * 60 * 1000;
const TIMEOUT_MS = 9000;
const RETRY_BASE_MS = 400;

// One in-flight sync per customer and platform. Two clicks, or a double-submit
// from two tabs, share the same platform request and the same DB write.
const inflight = new Map();

export function platformAvailable(platform) {
  if (platform === 'youtube') return Boolean(String(process.env.YOUTUBE_API_KEY || '').trim());
  if (platform === 'instagram') {
    return Boolean(String(process.env.INSTAGRAM_ACCESS_TOKEN || '').trim()
      && String(process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID || '').trim());
  }
  // TikTok oEmbed is public but exposes video embeds only, not a full profile.
  return true;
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
  if (platform === 'youtube') return `${cfg.base}${handle}`;
  return `${cfg.base}${handle}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Timeout, then at most two retries. Only 429, 5xx and network/abort errors are
// retried; a 400/401/403/404 is a real answer and is returned at once. The URL
// is never logged because it carries API keys and access tokens.
async function getJson(url, { retries = 2 } = {}) {
  let attempt = 0;
  for (;;) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json' } });
    } catch (err) {
      clearTimeout(timer);
      if (attempt >= retries) {
        const e = new Error(err?.name === 'AbortError' ? 'timeout' : 'network error');
        e.code = err?.name === 'AbortError' ? 'TIMEOUT' : 'PROVIDER';
        throw e;
      }
      await sleep(RETRY_BASE_MS * (2 ** attempt));
      attempt += 1;
      continue;
    }
    clearTimeout(timer);
    if (res.status === 429) {
      if (attempt >= retries) { const e = new Error('rate-limited'); e.code = 'RATE_LIMIT'; throw e; }
      const after = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 3000) : RETRY_BASE_MS * (2 ** attempt));
      attempt += 1;
      continue;
    }
    if (res.status >= 500) {
      if (attempt >= retries) { const e = new Error(`provider status ${res.status}`); e.code = 'PROVIDER'; throw e; }
      await sleep(RETRY_BASE_MS * (2 ** attempt));
      attempt += 1;
      continue;
    }
    if (res.status === 401 || res.status === 403) { const e = new Error('provider credentials rejected'); e.code = 'AUTH'; throw e; }
    if (res.status === 404) { const e = new Error('profile not found'); e.code = 'NOT_FOUND'; throw e; }
    if (!res.ok) { const e = new Error(`provider status ${res.status}`); e.code = 'PROVIDER'; throw e; }
    return await res.json();
  }
}

// ---------------------------------------------------------------- YouTube ---
async function fetchYouTube(handle) {
  const key = String(process.env.YOUTUBE_API_KEY || '').trim();
  if (!key) {
    return { ok: false, code: 'NOT_CONFIGURED', message: 'YouTube profile access needs a YouTube Data API key on the server. Ask the site owner to add YOUTUBE_API_KEY. You can still boost a YouTube video by pasting its link in New Order.' };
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
    metrics: {
      followers: numOrNull(stats.subscriberCount),
      following: null,
      posts: numOrNull(stats.videoCount),
      views: numOrNull(stats.viewCount),
      likes: null,
    },
  };
  const items = [];
  const uploads = channel.contentDetails?.relatedPlaylists?.uploads;
  if (uploads) {
    const pl = await getJson(`${base}/playlistItems?part=snippet,contentDetails&maxResults=12&playlistId=${uploads}&key=${key}`);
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
          views: numOrNull(v.statistics?.viewCount),
          likes: numOrNull(v.statistics?.likeCount),
          comments: numOrNull(v.statistics?.commentCount),
        });
      }
    }
  }
  return { ok: true, profile, items };
}

// ----------------------------------------------------------------- TikTok ---
async function fetchTikTok(handle) {
  // TikTok oEmbed is public but only returns one video's embed data, not a
  // profile or a post library. Returning a connected profile with fabricated
  // counts is not acceptable, so the connection is stored with a clear limit.
  return {
    ok: false,
    code: 'NOT_SUPPORTED',
    message: 'TikTok does not offer public profile and post data without OAuth access. Connect is saved for reference, but metrics and posts stay Unavailable. You can boost a TikTok video by pasting its link in New Order.',
  };
}

// -------------------------------------------------------------- Instagram ---
async function fetchInstagram(handle) {
  const token = String(process.env.INSTAGRAM_ACCESS_TOKEN || '').trim();
  const businessId = String(process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID || '').trim();
  if (!token || !businessId) {
    return {
      ok: false,
      code: 'NOT_CONFIGURED',
      message: 'Instagram profile access needs Graph API credentials on the server (INSTAGRAM_ACCESS_TOKEN and INSTAGRAM_BUSINESS_ACCOUNT_ID). Until then, metrics and posts stay Unavailable. You can boost a post by pasting its link in New Order.',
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
    metrics: {
      followers: numOrNull(b.followers_count),
      following: numOrNull(b.follows_count),
      posts: numOrNull(b.media_count),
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
    likes: numOrNull(m.like_count),
    comments: numOrNull(m.comments_count),
  }));
  return { ok: true, profile, items };
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) && v !== null && v !== undefined ? n : null;
}

async function fetchFromPlatform(platform, handle) {
  try {
    if (platform === 'youtube') return await fetchYouTube(handle);
    if (platform === 'instagram') return await fetchInstagram(handle);
    return await fetchTikTok(handle);
  } catch (e) {
    if (e.code === 'RATE_LIMIT') return { ok: false, code: 'RATE_LIMIT', message: 'The platform is rate-limiting requests. Cached data stays visible; try Refresh again in a few minutes.' };
    if (e.code === 'AUTH') return { ok: false, code: 'AUTH', message: 'The platform rejected the server API credentials. Ask the site owner to check them. Cached data stays visible.' };
    if (e.code === 'NOT_FOUND') return { ok: false, code: 'NOT_FOUND', message: 'No profile was found for that username. Check the spelling or profile URL.' };
    if (e.code === 'TIMEOUT') return { ok: false, code: 'UNAVAILABLE', message: 'The platform took too long to answer. Cached data stays visible; try Refresh later.' };
    return { ok: false, code: 'UNAVAILABLE', message: 'The platform did not respond. Cached data stays visible; try Refresh later.' };
  }
}

export function serializeAccount(row, includeContent = false) {
  if (!row) return null;
  const out = {
    platform: row.platform,
    handle: row.handle,
    status: row.status,
    profileUrl: row.profile_url,
    profile: safeJson(row.snapshot_json),
    items: includeContent ? (safeJson(row.content_json) || []) : undefined,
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
  if (existing) {
    db.prepare('UPDATE social_accounts SET handle=?, profile_url=?, status=?, snapshot_json=NULL, content_json=NULL, last_synced_at=0, last_error=NULL, updated_at=? WHERE user_id=? AND platform=?')
      .run(handle, profileUrl(platform, handle), 'connecting', now, user.id, platform);
  } else {
    db.prepare(`INSERT INTO social_accounts (user_id, platform, handle, profile_url, status, snapshot_json, content_json, last_synced_at, last_error, created_at, updated_at)
      VALUES (?,?,?,?,?,NULL,NULL,0,NULL,?,?)`)
      .run(user.id, platform, handle, profileUrl(platform, handle), 'connecting', now, now);
  }
  return syncAccount(db, user, platform, { force: true });
}

// Fetch and cache. A cached snapshot is returned when it is still fresh unless
// the caller asks for a forced refresh.
export async function syncAccount(db, user, platform, { force = false } = {}) {
  const key = `${user.id}:${platform}`;
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
  const row = db.prepare('SELECT * FROM social_accounts WHERE user_id=? AND platform=?').get(user.id, platform);
  if (!row) return null;
  const fresh = row.last_synced_at && Date.now() - Number(row.last_synced_at) < CACHE_MS;
  if (!force && fresh) return serializeAccount(row, true);

  const result = await fetchFromPlatform(platform, row.handle);
  const now = Date.now();
  if (result.ok) {
    db.prepare('UPDATE social_accounts SET status=?, snapshot_json=?, content_json=?, last_synced_at=?, last_error=NULL, updated_at=? WHERE user_id=? AND platform=?')
      .run('connected', JSON.stringify(result.profile), JSON.stringify(result.items || []), now, now, user.id, platform);
  } else if (result.code === 'NOT_CONFIGURED' || result.code === 'NOT_SUPPORTED') {
    // Connection is valid and saved, but this environment cannot read the data.
    db.prepare('UPDATE social_accounts SET status=?, last_error=?, updated_at=? WHERE user_id=? AND platform=?')
      .run('limited', result.message, now, user.id, platform);
  } else {
    const kept = row.snapshot_json;
    db.prepare('UPDATE social_accounts SET status=?, last_error=?, updated_at=?, snapshot_json=? WHERE user_id=? AND platform=?')
      .run(kept ? 'stale' : 'error', result.message, now, kept, user.id, platform);
  }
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
