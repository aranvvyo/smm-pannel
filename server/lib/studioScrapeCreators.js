// ScrapeCreators adapter — public Instagram, TikTok and YouTube data.
//
// Chosen because one key covers all three platforms, the docs publish a real
// profile + post/video-list endpoint per platform, most calls cost 1 credit and
// purchased credits do not expire. Free start: 100 credits, no card.
// Docs: https://docs.scrapecreators.com  Pricing: https://scrapecreators.com/pricing
//
// Rules kept from the rest of Creator Studio:
//  * Only public data. No passwords, no OAuth takeover of a customer account.
//  * No invented values. A missing metric stays null ("Unavailable" in the UI).
//  * Only thumbnails/URLs that the provider returned. No random images.
//  * The key stays on the server and is sent in the x-api-key header only.

import { numberOrNull } from './studioHttp.js';
import {
  activeKey, providerEnabled, anyKeyConfigured, recordProviderRequest, providerGetJson, snapshot,
} from './studioProvider.js';

const API = 'https://api.scrapecreators.com';
const CACHE_MAX_AGE = '1d'; // provider cache hit costs 0 credits; keeps refresh fast

// A key saved in the admin panel is used first; SCRAPECREATORS_API_KEY is the
// fallback. The integration switch in the admin panel can turn the provider off
// without deleting the saved key.
export function providerKey() {
  return activeKey();
}

export function providerAvailable() {
  return anyKeyConfigured() && providerEnabled();
}

// One provider call. The request manager picks a healthy key, fails over when
// the key itself is the problem, and records the result per key.
async function call(path, params = {}, { fetchImpl } = {}) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  try {
    const data = await providerGetJson(url.toString(), { fetchImpl });
    recordProviderRequest(null, 200);
    return data;
  } catch (err) {
    recordProviderRequest(err?.code || 'PROVIDER', null);
    throw err;
  }
}

// Health of every configured key (no secrets). Used by the admin panel.
export function keysHealth() {
  return snapshot();
}

// ------------------------------------------------------------- normalizers ---

function pickCandidate(candidates, maxWidth = 720) {
  const list = (candidates || []).filter((c) => c && c.url);
  if (!list.length) return null;
  const wide = [...list].sort((a, b) => (b.width || 0) - (a.width || 0));
  const fit = wide.find((c) => c.width && c.width <= maxWidth);
  return (fit || wide[0]).url;
}

function igCaption(item) {
  return item?.caption?.text || item?.edge_media_to_caption?.edges?.[0]?.node?.text || '';
}

function igShortcode(item) {
  const url = item?.url || item?.share_url || '';
  const m = /instagram\.com\/(?:[^/]+\/)?(p|reel|tv)\/([A-Za-z0-9_-]+)/.exec(url);
  if (m) return { kind: m[1], code: m[2] };
  return { kind: 'p', code: item?.code || item?.shortcode || null };
}

export function parseInstagramProfile(user) {
  if (!user) return null;
  return {
    platform: 'instagram',
    handle: user.username || '',
    displayName: user.full_name || user.username || '',
    avatarUrl: user.profile_pic_url_hd || user.profile_pic_url || null,
    profileUrl: user.username ? `https://www.instagram.com/${user.username}/` : null,
    bio: user.biography || null,
    verified: Boolean(user.is_verified),
    metrics: {
      followers: numberOrNull(user.edge_followed_by?.count),
      following: numberOrNull(user.edge_follow?.count),
      posts: numberOrNull(user.edge_owner_to_timeline_media?.count),
      views: null,
      likes: null,
    },
  };
}

// A post/reel item from GET /v2/instagram/user/posts (or a profile grid node).
export function parseInstagramItem(item) {
  if (!item) return null;
  const pk = String(item.pk || item.id || '').trim();
  if (!pk) return null;
  const { kind, code } = igShortcode(item);
  const url = item.url || item.share_url
    || (code ? `https://www.instagram.com/${kind}/${code}/` : null);
  const isVideo = Boolean(item.video_versions || item.media_type === 2 || item.is_video || item.product_type === 'clips');
  const image = pickCandidate(item.image_versions2?.candidates)
    || item.thumbnail_src
    || item.display_url
    || item.edge_media_to_caption?.edges?.[0]?.node?.thumbnail_src
    || null;
  return {
    id: pk,
    type: isVideo ? (item.product_type === 'clips' || kind === 'reel' ? 'Reel' : 'Video') : (item.media_type === 8 || item.carousel_media ? 'Carousel' : 'Post'),
    caption: igCaption(item),
    url,
    thumbnail: image,
    publishedAt: item.taken_at ? new Date(Number(item.taken_at) * 1000).toISOString()
      : (item.device_timestamp ? new Date(Math.floor(Number(item.device_timestamp) / 1000)).toISOString() : null),
    views: numberOrNull(item.play_count ?? item.video_view_count ?? item.video_play_count),
    likes: numberOrNull(item.like_count ?? item.edge_liked_by?.count ?? item.edge_media_preview_like?.count),
    comments: numberOrNull(item.comment_count ?? item.edge_media_to_comment?.count),
  };
}

export function parseTikTokProfile(payload) {
  const user = payload?.user || {};
  if (!user.uniqueId && !user.id) return null;
  const stats = payload?.stats || user.stats || {};
  return {
    platform: 'tiktok',
    handle: user.uniqueId || '',
    displayName: user.nickname || user.uniqueId || '',
    avatarUrl: user.avatarLarger || user.avatarMedium || user.avatarThumb || null,
    profileUrl: user.uniqueId ? `https://www.tiktok.com/@${user.uniqueId}` : null,
    bio: user.signature || null,
    verified: Boolean(user.verified),
    private: Boolean(user.privateAccount),
    metrics: {
      followers: numberOrNull(stats.followerCount),
      following: numberOrNull(stats.followingCount),
      posts: numberOrNull(stats.videoCount),
      views: null,
      likes: numberOrNull(stats.heartCount ?? stats.heart),
    },
  };
}

// TikTok now lists HEIC covers first and a JPEG copy last. Browsers cannot draw
// HEIC, so prefer a format they can render. The chosen URL is always one the
// provider returned: nothing is rewritten.
const BROWSER_SAFE_IMAGE = /\.(jpe?g|png|webp|gif)(?:$|[?#])/i;
const isHeic = (url) => /\.(heic|heif)(?:$|[?#])/i.test(String(url));

export function pickCoverUrl(list) {
  const urls = (Array.isArray(list) ? list : []).filter((u) => typeof u === 'string' && u);
  if (!urls.length) return null;
  return urls.find((u) => BROWSER_SAFE_IMAGE.test(u))
    || urls.find((u) => !isHeic(u))
    || urls[0];
}

export function parseTikTokItem(item, handle) {
  if (!item) return null;
  const id = String(item.id || item.aweme_id || '').trim();
  if (!id) return null;
  const stats = item.stats || item.statistics || {};
  const cover = pickCoverUrl(item.video?.cover?.url_list)
    || pickCoverUrl(item.video?.origin_cover?.url_list)
    || pickCoverUrl(item.video?.dynamic_cover?.url_list)
    || pickCoverUrl(item.cover?.url_list);
  const uniqueId = item.author?.uniqueId || handle;
  const created = numberOrNull(item.create_time ?? item.createTime);
  return {
    id,
    type: 'Video',
    caption: item.desc || '',
    url: item.share_url || item.shareUrl || `https://www.tiktok.com/@${uniqueId}/video/${id}`,
    thumbnail: cover,
    publishedAt: created ? new Date(created * 1000).toISOString() : null,
    views: numberOrNull(stats.playCount ?? stats.play_count),
    likes: numberOrNull(stats.diggCount ?? stats.digg_count),
    comments: numberOrNull(stats.commentCount ?? stats.comment_count),
  };
}

function ytAvatar(channel) {
  const sources = channel?.avatar?.image?.sources || [];
  return [...sources].sort((a, b) => (b.width || 0) - (a.width || 0))[0]?.url || null;
}

function countFromText(text) {
  // "2.75M subscribers" / "9,221 videos" / "2,170,355,382 views"
  const m = /([\d,.]+)\s*([KMB])?/i.exec(String(text || ''));
  if (!m) return null;
  const base = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(base)) return null;
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[String(m[2] || '').toUpperCase()] || 1;
  return Math.round(base * mult);
}

export function parseYouTubeChannel(payload) {
  if (!payload?.channelId && !payload?.name) return null;
  const handleMatch = /@([A-Za-z0-9._-]+)/.exec(String(payload.channel || ''));
  return {
    platform: 'youtube',
    handle: handleMatch ? handleMatch[1] : (payload.channelId || ''),
    displayName: payload.name || '',
    avatarUrl: ytAvatar(payload),
    profileUrl: payload.channel || (payload.channelId ? `https://www.youtube.com/channel/${payload.channelId}` : null),
    bio: payload.description || null,
    metrics: {
      followers: numberOrNull(payload.subscriberCount) ?? countFromText(payload.subscriberCountText),
      following: null,
      posts: countFromText(payload.videoCountText),
      views: countFromText(payload.viewCountText),
      likes: null,
    },
    channelId: payload.channelId || null,
  };
}

export function parseYouTubeVideo(v) {
  if (!v?.id) return null;
  const id = String(v.id).trim();
  return {
    id,
    type: /short/i.test(String(v.type || '')) ? 'Short' : 'Video',
    caption: v.title || '',
    url: v.url || `https://www.youtube.com/watch?v=${id}`,
    // Only the URL the provider returned. Never build an i.ytimg.com link here.
    thumbnail: v.thumbnail || v.thumbnailUrl || v.thumbnail_url || null,
    publishedAt: v.publishedTime || null,
    views: numberOrNull(v.viewCountInt) ?? countFromText(v.viewCountText),
    likes: numberOrNull(v.likeCountInt),
    comments: numberOrNull(v.commentCountInt),
  };
}

// ------------------------------------------------------------------- fetch ---
// Each function returns { profile, items, nextCursor, hasMore }.
// Cursors are provider tokens; they are stored server-side only.

export async function fetchInstagram(handle, cursor, deps = {}) {
  const profileRes = await call('/v1/instagram/profile', {
    handle,
    cache_max_age: CACHE_MAX_AGE,
  }, deps);
  const user = profileRes?.data?.user || profileRes?.user;
  if (!user) { const e = new Error('Profile not found.'); e.code = 'NOT_FOUND'; throw e; }
  if (user.is_private && !(user.edge_owner_to_timeline_media?.edges?.length)) {
    const e = new Error('This Instagram profile is private.');
    e.code = 'PRIVATE';
    throw e;
  }
  const profile = parseInstagramProfile({ ...user, username: user.username || handle });
  let items = [];
  let nextCursor = null;
  let hasMore = false;
  try {
    const posts = await call('/v2/instagram/user/posts', {
      handle,
      next_max_id: cursor || undefined,
      cache_max_age: CACHE_MAX_AGE,
    }, deps);
    items = (posts?.items || []).map(parseInstagramItem).filter(Boolean);
    nextCursor = posts?.next_max_id ? String(posts.next_max_id) : null;
    hasMore = Boolean(posts?.more_available && nextCursor);
  } catch (e) {
    if (e.code === 'NOT_FOUND' && cursor) throw e;
    // The profile call succeeded. Keep the profile and use the grid nodes as a
    // content fallback instead of dropping a working connection.
    const edges = user.edge_owner_to_timeline_media?.edges || [];
    items = edges.map((edge) => parseInstagramItem(edge?.node)).filter(Boolean);
    if (!items.length && e.code === 'PRIVATE') hasMore = false;
  }
  return { profile, items, nextCursor, hasMore };
}

export async function fetchTikTok(handle, cursor, deps = {}) {
  const profileRes = await call('/v1/tiktok/profile', {
    handle,
    cache_max_age: CACHE_MAX_AGE,
  }, deps);
  const profile = parseTikTokProfile(profileRes);
  if (!profile) { const e = new Error('Profile not found.'); e.code = 'NOT_FOUND'; throw e; }
  // A private TikTok account answers with an empty profile (0 followers, 0 posts).
  // Report it as private instead of showing a real-looking zero, and do not
  // spend a second credit on a video list that cannot exist.
  if (profile.private) { const e = new Error('This TikTok profile is private.'); e.code = 'PRIVATE'; throw e; }
  const videoRes = await call('/v3/tiktok/profile/videos', {
    handle,
    max_cursor: cursor || undefined,
    cache_max_age: CACHE_MAX_AGE,
  }, deps);
  // /v3/tiktok/profile/videos answers with `aweme_list` (snake_case aweme items).
  const items = (videoRes?.itemList || videoRes?.items || videoRes?.aweme_list || [])
    .map((i) => parseTikTokItem(i, profile.handle || handle))
    .filter(Boolean);
  const nextCursor = videoRes?.max_cursor ? String(videoRes.max_cursor) : null;
  const hasMore = Boolean(Number(videoRes?.has_more) && nextCursor);
  return { profile, items, nextCursor, hasMore };
}

export async function fetchYouTube(handle, cursor, deps = {}) {
  const channelParams = handle.startsWith('channel:')
    ? { channelId: handle.slice(8) }
    : { handle: handle.replace(/^@/, '') };
  const channelRes = await call('/v1/youtube/channel', {
    ...channelParams,
    cache_max_age: CACHE_MAX_AGE,
  }, deps);
  const profile = parseYouTubeChannel(channelRes);
  if (!profile) { const e = new Error('Channel not found.'); e.code = 'NOT_FOUND'; throw e; }
  const channelId = channelRes.channelId || (handle.startsWith('channel:') ? handle.slice(8) : null);
  const videos = await call('/v1/youtube/channel-videos', {
    ...(channelId ? { channelId } : channelParams),
    continuationToken: cursor || undefined,
    cache_max_age: CACHE_MAX_AGE,
  }, deps);
  const items = (videos?.videos || []).map(parseYouTubeVideo).filter(Boolean);
  const nextCursor = videos?.continuationToken ? String(videos.continuationToken) : null;
  return { profile, items, nextCursor, hasMore: Boolean(nextCursor) };
}
