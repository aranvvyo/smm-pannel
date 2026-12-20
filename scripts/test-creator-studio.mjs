// Creator Studio tests — provider parsing, pagination, URL rules and limits.
// Fixtures are shaped after the published ScrapeCreators responses
// (https://docs.scrapecreators.com). No network call is made: fetch is stubbed.

import assert from 'node:assert/strict';

process.env.SCRAPECREATORS_API_KEY = 'test-key';

const {
  parseInstagramProfile, parseInstagramItem, parseTikTokProfile, parseTikTokItem,
  parseYouTubeChannel, parseYouTubeVideo, fetchInstagram, fetchTikTok, fetchYouTube,
} = await import('../server/lib/studioScrapeCreators.js');
const {
  normalizeHandle, contentBelongsToPlatform, takeToken, platformAvailable, platformSource,
} = await import('../server/lib/creatorStudio.js');

let passed = 0;
const ok = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok ${name}`);
};

// ------------------------------------------------------------- fixtures -----
const igProfile = {
  data: {
    user: {
      username: 'barstoolsports',
      full_name: 'Barstool Sports',
      biography: 'Sports.',
      is_verified: true,
      profile_pic_url_hd: 'https://scontent.example/avatar_hd.jpg',
      edge_followed_by: { count: 12000000 },
      edge_follow: { count: 12 },
      edge_owner_to_timeline_media: {
        count: 54321,
        edges: [],
      },
    },
  },
};

const igPosts = {
  success: true,
  num_results: 2,
  more_available: true,
  next_max_id: '3599731065704772932_260462810',
  items: [
    {
      pk: '3600545900919030401',
      code: 'DH3tWudxIKB',
      taken_at: 1743438518,
      media_type: 2,
      product_type: 'clips',
      caption: { text: 'First post' },
      image_versions2: {
        candidates: [
          { width: 1080, url: 'https://cdn.example/big.jpg' },
          { width: 640, url: 'https://cdn.example/640.jpg' },
          { width: 150, url: 'https://cdn.example/150.jpg' },
        ],
      },
      video_versions: [{ url: 'https://cdn.example/video.mp4' }],
      play_count: 1318,
      like_count: 126,
      comment_count: 12,
      url: 'https://www.instagram.com/barstoolsports/reel/DH3tWudxIKB/',
    },
    {
      pk: '3600545900919030402',
      code: 'DABC1234567',
      taken_at: 1743000000,
      media_type: 1,
      caption: null,
      image_versions2: { candidates: [{ width: 1080, url: 'https://cdn.example/photo.jpg' }] },
      like_count: null,
      comment_count: null,
      play_count: null,
      url: 'https://www.instagram.com/barstoolsports/p/DABC1234567/',
    },
  ],
};

const ttProfile = {
  success: true,
  user: {
    id: '6659752019493208069',
    uniqueId: 'stoolpresidente',
    nickname: 'Dave Portnoy',
    avatarLarger: 'https://p16-sign.example/avatar.jpg',
    signature: 'El Presidente',
    verified: true,
    privateAccount: false,
  },
  stats: { followerCount: 4100000, followingCount: 74, heartCount: 190400000, videoCount: 2017 },
};

const ttVideos = {
  success: true,
  has_more: 1,
  max_cursor: 1738435195000,
  itemList: [
    {
      id: '7470969622276164906',
      desc: 'TikTok caption',
      create_time: 1739470692,
      stats: { playCount: 250000, diggCount: 12000, commentCount: 340, shareCount: 90 },
      video: { cover: { url_list: ['https://p16-sign.example/cover.jpg'] } },
      share_url: 'https://www.tiktok.com/@stoolpresidente/video/7470969622276164906',
    },
  ],
};

const ytChannel = {
  success: true,
  channelId: 'UCxcTeAKWJca6XyJ37_ZoKIQ',
  channel: 'http://www.youtube.com/@ThePatMcAfeeShow',
  name: 'The Pat McAfee Show',
  avatar: { image: { sources: [
    { url: 'https://yt3.example/s72.jpg', width: 72 },
    { url: 'https://yt3.example/s160.jpg', width: 160 },
  ] } },
  description: 'Sports talk.',
  subscriberCount: 2750000,
  subscriberCountText: '2.75M subscribers',
  videoCountText: '9,221 videos',
  viewCountText: '2,170,355,382 views',
};

const ytVideos = {
  success: true,
  continuationToken: 'CAUQAA',
  videos: [
    {
      type: 'video',
      id: '5EWaxmWgQMI',
      url: 'https://www.youtube.com/watch?v=5EWaxmWgQMI',
      title: 'A video title',
      thumbnail: 'https://i.ytimg.com/vi/5EWaxmWgQMI/hqdefault.jpg',
      viewCountText: '110,447 views',
      viewCountInt: 110447,
      publishedTime: '2025-01-23T22:48:53.914Z',
    },
  ],
};

const stubFetch = (map) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers });
    const match = Object.keys(map).find((path) => String(url).includes(path));
    if (!match) throw new Error(`unexpected URL ${url}`);
    const body = map[match];
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => (typeof body === 'function' ? body() : body),
    };
  };
  return { fetchImpl, calls };
};

// ---------------------------------------------------------------- tests -----
console.log('Creator Studio');

await ok('normalizes Instagram handles and URLs', () => {
  assert.equal(normalizeHandle('instagram', '@foo.bar'), 'foo.bar');
  assert.equal(normalizeHandle('instagram', 'https://www.instagram.com/foo.bar/'), 'foo.bar');
  assert.throws(() => normalizeHandle('instagram', 'https://www.instagram.com/p/Cabc123/'), /post link/);
  assert.throws(() => normalizeHandle('instagram', 'https://tiktok.com/@x'), /not a Instagram URL/);
});

await ok('normalizes TikTok and YouTube profiles', () => {
  assert.equal(normalizeHandle('tiktok', 'https://www.tiktok.com/@name?lang=en'), 'name');
  assert.throws(() => normalizeHandle('tiktok', 'https://www.tiktok.com/video/123'), /TikTok profile URL/);
  assert.equal(normalizeHandle('youtube', 'https://www.youtube.com/@Chan'), 'Chan');
  assert.equal(
    normalizeHandle('youtube', 'https://www.youtube.com/channel/UCxcTeAKWJca6XyJ37_ZoKIQ'),
    'channel:UCxcTeAKWJca6XyJ37_ZoKIQ'
  );
  assert.throws(() => normalizeHandle('youtube', 'https://youtu.be/abc'), /YouTube channel URL/);
});

await ok('parses an Instagram profile', () => {
  const p = parseInstagramProfile(igProfile.data.user);
  assert.equal(p.handle, 'barstoolsports');
  assert.equal(p.displayName, 'Barstool Sports');
  assert.equal(p.avatarUrl, 'https://scontent.example/avatar_hd.jpg');
  assert.equal(p.metrics.followers, 12000000);
  assert.equal(p.metrics.posts, 54321);
  assert.equal(p.metrics.views, null);
});

await ok('parses Instagram posts with real thumbnails and metrics', () => {
  const [reel, photo] = igPosts.items.map(parseInstagramItem);
  assert.equal(reel.id, '3600545900919030401');
  assert.equal(reel.type, 'Reel');
  assert.equal(reel.thumbnail, 'https://cdn.example/640.jpg');
  assert.equal(reel.caption, 'First post');
  assert.equal(reel.views, 1318);
  assert.equal(reel.likes, 126);
  assert.equal(reel.comments, 12);
  assert.equal(reel.url, 'https://www.instagram.com/barstoolsports/reel/DH3tWudxIKB/');
  assert.equal(photo.type, 'Post');
  assert.equal(photo.thumbnail, 'https://cdn.example/photo.jpg');
  // Missing engagement stays null so the UI shows "Unavailable", not 0.
  assert.equal(photo.likes, null);
  assert.equal(photo.comments, null);
  assert.equal(photo.views, null);
});

await ok('parses a TikTok profile and video', () => {
  const p = parseTikTokProfile(ttProfile);
  assert.equal(p.handle, 'stoolpresidente');
  assert.equal(p.metrics.followers, 4100000);
  assert.equal(p.metrics.likes, 190400000);
  assert.equal(p.metrics.posts, 2017);
  const v = parseTikTokItem(ttVideos.itemList[0], 'stoolpresidente');
  assert.equal(v.id, '7470969622276164906');
  assert.equal(v.thumbnail, 'https://p16-sign.example/cover.jpg');
  assert.equal(v.views, 250000);
  assert.equal(v.likes, 12000);
  assert.equal(v.comments, 340);
  assert.equal(v.url, 'https://www.tiktok.com/@stoolpresidente/video/7470969622276164906');
});

await ok('parses a YouTube channel and video', () => {
  const p = parseYouTubeChannel(ytChannel);
  assert.equal(p.handle, 'ThePatMcAfeeShow');
  assert.equal(p.avatarUrl, 'https://yt3.example/s160.jpg');
  assert.equal(p.metrics.followers, 2750000);
  assert.equal(p.metrics.posts, 9221);
  assert.equal(p.metrics.views, 2170355382);
  const v = parseYouTubeVideo(ytVideos.videos[0]);
  assert.equal(v.id, '5EWaxmWgQMI');
  assert.equal(v.views, 110447);
  assert.equal(v.likes, null); // not returned by the list endpoint
  assert.equal(v.thumbnail, 'https://i.ytimg.com/vi/5EWaxmWgQMI/hqdefault.jpg');
});

await ok('never invents a thumbnail when the provider omits it', () => {
  const noThumb = (item, parse) => parse({ ...item, thumbnail: undefined, thumbnailUrl: undefined, thumbnail_url: undefined });
  assert.equal(noThumb(ytVideos.videos[0], parseYouTubeVideo).thumbnail, null);
  assert.equal(noThumb({ pk: '1', code: 'ABC' }, parseInstagramItem).thumbnail, null);
  assert.equal(noThumb({ id: '123' }, (i) => parseTikTokItem(i, 'stoolpresidente')).thumbnail, null);
});

await ok('Instagram fetch sends the key, uses the provider and keeps the cursor', async () => {
  const { fetchImpl, calls } = stubFetch({
    '/v1/instagram/profile': igProfile,
    '/v2/instagram/user/posts': igPosts,
  });
  const res = await fetchInstagram('barstoolsports', null, { fetchImpl });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers['x-api-key'], 'test-key');
  assert.match(calls[0].url, /handle=barstoolsports/);
  assert.match(calls[1].url, /cache_max_age=1d/);
  assert.equal(res.profile.displayName, 'Barstool Sports');
  assert.equal(res.items.length, 2);
  assert.equal(res.hasMore, true);
  assert.equal(res.nextCursor, '3599731065704772932_260462810');

  const next = stubFetch({
    '/v1/instagram/profile': igProfile,
    '/v2/instagram/user/posts': igPosts,
  });
  await fetchInstagram('barstoolsports', res.nextCursor, { fetchImpl: next.fetchImpl });
  assert.match(next.calls[1].url, /next_max_id=3599731065704772932_260462810/);
});

await ok('Instagram keeps the profile when the post list fails', async () => {
  const { fetchImpl } = stubFetch({ '/v1/instagram/profile': igProfile });
  const res = await fetchInstagram('barstoolsports', null, { fetchImpl });
  assert.equal(res.profile.handle, 'barstoolsports');
  assert.deepEqual(res.items, []);
});

await ok('TikTok parses the live aweme_list shape', async () => {
  // Real /v3/tiktok/profile/videos answer: aweme_list with snake_case statistics.
  const live = {
    success: true,
    has_more: 1,
    max_cursor: 1797192160574,
    aweme_list: [{
      aweme_id: '7721074443547708686',
      desc: 'A real caption',
      create_time: 1797702760,
      share_url: 'https://www.tiktok.com/@stoolpresidente/video/7721074443547708686',
      statistics: { play_count: 187944, digg_count: 24519, comment_count: 240 },
      video: { cover: { url_list: [
        'https://p16-sign.example/a.heic?sig=1',
        'https://p16-sign.example/b.heic?sig=2',
        'https://p16-sign.example/live-cover.jpg?sig=3',
      ] } },
    }],
  };
  const { fetchImpl } = stubFetch({ '/v1/tiktok/profile': ttProfile, '/v3/tiktok/profile/videos': live });
  const res = await fetchTikTok('stoolpresidente', null, { fetchImpl });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].id, '7721074443547708686');
  // HEIC is listed first by the live API; the JPEG copy must win.
  assert.equal(res.items[0].thumbnail, 'https://p16-sign.example/live-cover.jpg?sig=3');
  assert.equal(res.items[0].views, 187944);
  assert.equal(res.items[0].likes, 24519);
  assert.equal(res.items[0].comments, 240);
  assert.equal(res.nextCursor, '1797192160574');
  assert.equal(res.hasMore, true);
});

await ok('private profiles report PRIVATE and stop early', async () => {
  // Real Instagram answer: is_private true, no media edges.
  const igPrivate = { data: { user: { username: 'john.doe.1987', is_private: true, edge_owner_to_timeline_media: { edges: [] } } } };
  const ig = stubFetch({ '/v1/instagram/profile': igPrivate });
  await assert.rejects(fetchInstagram('john.doe.1987', null, { fetchImpl: ig.fetchImpl }), (e) => e.code === 'PRIVATE');

  // Real TikTok answer: privateAccount true. The paid video list is skipped.
  const ttPrivate = { success: true, user: { uniqueId: 'privateaccount9182', privateAccount: true } };
  const tt = stubFetch({ '/v1/tiktok/profile': ttPrivate });
  await assert.rejects(fetchTikTok('privateaccount9182', null, { fetchImpl: tt.fetchImpl }), (e) => e.code === 'PRIVATE');
  assert.equal(tt.calls.length, 1);
});

await ok('unknown profiles report NOT_FOUND from every platform', async () => {
  const at = (status, body, calls = []) => async (url) => {
    calls.push(String(url));
    return { ok: status < 400, status, headers: { get: () => null }, json: async () => body };
  };
  // Instagram and YouTube answer HTTP 404 with an error body.
  await assert.rejects(fetchInstagram('nope', null, { fetchImpl: at(404, { message: 'Profile is unavailable on Instagram' }) }), (e) => e.code === 'NOT_FOUND');
  await assert.rejects(fetchYouTube('nope', null, { fetchImpl: at(404, { message: "Account doesn't exist" }) }), (e) => e.code === 'NOT_FOUND');
  // TikTok answers HTTP 200 with account_deactivated and no user.
  const calls = [];
  await assert.rejects(fetchTikTok('nope', null, { fetchImpl: at(200, { success: true, account_deactivated: true, message: "Account doesn't exist" }, calls) }), (e) => e.code === 'NOT_FOUND');
  assert.equal(calls.length, 1);
});

await ok('a rejected key reports AUTH on every platform', async () => {
  const deny = async () => ({ ok: false, status: 401, headers: { get: () => null }, json: async () => ({ message: 'unauthorized' }) });
  for (const run of [fetchInstagram, fetchTikTok, fetchYouTube]) {
    await assert.rejects(run('someone', null, { fetchImpl: deny }), (e) => e.code === 'AUTH');
  }
});

await ok('TikTok fetch returns videos and the next cursor', async () => {
  const { fetchImpl, calls } = stubFetch({
    '/v1/tiktok/profile': ttProfile,
    '/v3/tiktok/profile/videos': ttVideos,
  });
  const res = await fetchTikTok('stoolpresidente', null, { fetchImpl });
  assert.equal(calls.length, 2);
  assert.equal(res.items.length, 1);
  assert.equal(res.nextCursor, '1738435195000');
  assert.equal(res.hasMore, true);
  await fetchTikTok('stoolpresidente', res.nextCursor, { fetchImpl });
  assert.match(calls.at(-1).url, /max_cursor=1738435195000/);
});

await ok('YouTube fetch resolves the channel then its videos', async () => {
  const { fetchImpl, calls } = stubFetch({
    '/v1/youtube/channel-videos': ytVideos,
    '/v1/youtube/channel': ytChannel,
  });
  const res = await fetchYouTube('ThePatMcAfeeShow', null, { fetchImpl });
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /handle=ThePatMcAfeeShow/);
  assert.match(calls[1].url, /channelId=UCxcTeAKWJca6XyJ37_ZoKIQ/);
  assert.equal(res.profile.displayName, 'The Pat McAfee Show');
  assert.equal(res.hasMore, true);
});

await ok('provider is reported available when the key is set', () => {
  assert.equal(platformAvailable('instagram'), true);
  assert.equal(platformAvailable('tiktok'), true);
  assert.equal(platformSource('tiktok'), 'scrapecreators');
});

await ok('content URL must match the platform', () => {
  assert.equal(contentBelongsToPlatform('instagram', 'https://www.instagram.com/p/Cabc/'), true);
  assert.equal(contentBelongsToPlatform('instagram', 'https://www.tiktok.com/@a/video/1'), false);
  assert.equal(contentBelongsToPlatform('youtube', 'https://youtu.be/abc'), true);
  assert.equal(contentBelongsToPlatform('tiktok', 'javascript:alert(1)'), false);
});

await ok('per-customer limiter blocks the 3rd fetch in the window', () => {
  takeToken(424242, 'studio-fetch', 2, 60_000);
  takeToken(424242, 'studio-fetch', 2, 60_000);
  assert.throws(() => takeToken(424242, 'studio-fetch', 2, 60_000), /Too many profile requests/);
  // Another customer has its own budget.
  takeToken(999, 'studio-fetch', 2, 60_000);
});

console.log(`\nCreator Studio: ${passed} passed`);
