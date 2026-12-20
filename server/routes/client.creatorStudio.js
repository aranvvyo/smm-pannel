import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { ah, sendErr } from './_helpers.js';
import {
  PLATFORMS, platformAvailable, platformSource, connectAccount, syncAccount,
  listAccounts, disconnectAccount, loadMoreContent, takeToken,
} from '../lib/creatorStudio.js';
import { buildClientCatalog } from '../lib/clientCatalog.js';
import { floorEnforced } from '../lib/pricingMode.js';

const r = Router();

const PLATFORM_WORDS = {
  instagram: /\binstagram\b|\big\b/i,
  tiktok: /\btik\s?tok\b/i,
  youtube: /\byoutube\b/i,
};

// GET /api/studio/accounts — connections for the signed-in customer only.
r.get('/accounts', requireAuth, (req, res) => {
  const accounts = listAccounts(getDb(), req.user);
  return res.json({
    accounts,
    platforms: Object.keys(PLATFORMS).map((p) => ({
      key: p,
      label: PLATFORMS[p].label,
      profile_access: platformAvailable(p),
      source: platformSource(p),
    })),
  });
});

// Session-scoped limiter: 12 profile fetches per 10 minutes per customer.
// Cached reads are free and are not limited.
function guardProfileFetch(user) {
  takeToken(user.id, 'studio-fetch', 12, 10 * 60 * 1000);
}

// POST /api/studio/accounts — connect or change the public handle.
r.post('/accounts', requireAuth, ah(async (req, res) => {
  const { platform, handle } = req.body || {};
  if (!PLATFORMS[platform]) return sendErr(res, 400, 'Choose Instagram, TikTok or YouTube.');
  try {
    guardProfileFetch(req.user);
    const account = await connectAccount(getDb(), req.user, platform, handle);
    return res.status(201).json({ account });
  } catch (e) {
    if (e.code === 'BAD_HANDLE' || e.code === 'BAD_PLATFORM') return sendErr(res, 400, e.message, e.code);
    if (e.code === 'RATE_LIMITED') return sendErr(res, 429, e.message, e.code);
    // The provider answered but the profile cannot be used. Say why, and keep
    // any connection the customer already had.
    const statusByCode = { NOT_FOUND: 404, PRIVATE: 400, AUTH: 502, CREDITS: 502, TIMEOUT: 504, PROVIDER: 502, UNAVAILABLE: 502 };
    if (statusByCode[e.code]) return sendErr(res, statusByCode[e.code], e.message, e.code);
    console.error('[studio] connect failed:', String(e && e.message).slice(0, 160));
    return sendErr(res, 502, 'Could not save this profile right now. Try again later.', 'STUDIO_CONNECT');
  }
}));

// POST /api/studio/accounts/:platform/refresh — explicit refresh only.
r.post('/accounts/:platform/refresh', requireAuth, ah(async (req, res) => {
  const platform = String(req.params.platform || '');
  if (!PLATFORMS[platform]) return sendErr(res, 400, 'Unsupported platform.');
  try {
    guardProfileFetch(req.user);
  } catch (e) {
    return sendErr(res, 429, e.message, e.code);
  }
  const account = await syncAccount(getDb(), req.user, platform, { force: true });
  if (!account) return sendErr(res, 404, 'Connect this profile first.');
  return res.json({ account });
}));

// POST /api/studio/accounts/:platform/more — next page of posts/videos.
// Credits are only spent on an explicit click, never by polling.
r.post('/accounts/:platform/more', requireAuth, ah(async (req, res) => {
  const platform = String(req.params.platform || '');
  if (!PLATFORMS[platform]) return sendErr(res, 400, 'Unsupported platform.');
  if (!platformAvailable(platform)) return sendErr(res, 400, 'This server has no data provider for this platform.', 'NOT_CONFIGURED');
  try {
    guardProfileFetch(req.user);
  } catch (e) {
    return sendErr(res, 429, e.message, e.code);
  }
  const account = await loadMoreContent(getDb(), req.user, platform);
  if (!account) return sendErr(res, 404, 'Connect this profile first.');
  if (account.limitNotice) return res.status(502).json({ error: account.limitNotice, code: 'STUDIO_MORE', account });
  return res.json({ account });
}));

// DELETE /api/studio/accounts/:platform — revoke the connection.
r.delete('/accounts/:platform', requireAuth, (req, res) => {
  if (!PLATFORMS[req.params.platform]) return sendErr(res, 400, 'Unsupported platform.');
  disconnectAccount(getDb(), req.user, req.params.platform);
  return res.json({ ok: true });
});

// GET /api/studio/suggestions?platform=instagram
// Real catalog services only. The reason text describes a fact (price, refill,
// limits) and never invents ratings or delivery guarantees.
r.get('/suggestions', requireAuth, (req, res) => {
  const platform = String(req.query.platform || 'instagram');
  const word = PLATFORM_WORDS[platform];
  if (!word) return sendErr(res, 400, 'Unsupported platform.');
  const db = getDb();
  const noProfit = req.user.no_profit === 1;
  const cats = db.prepare('SELECT id, name, slug, icon FROM categories WHERE active=1').all();
  const allCategories = db.prepare('SELECT id, name FROM categories').all();
  const svcs = db.prepare(
    `SELECT id, category_id, provider_id, provider_service_id, name, description, speed_hint, type, quality, min, max,
       provider_rate, admin_rate, cost_inr, cost_checked_at, refill, cancel, status
     FROM services WHERE status=1 ORDER BY name`
  ).all();
  const providers = db.prepare('SELECT id, active FROM providers').all();
  const { categories } = buildClientCatalog({ categories: cats, allCategories, services: svcs, providers, noProfit, enforceFloor: floorEnforced(), popularIds: [] });
  const services = categories.flatMap((c) => c.services.map((s) => ({ ...s, category: c.name })))
    .filter((s) => word.test(s.name) || word.test(s.category));

  const scored = services.map((s) => {
    const name = s.name.toLowerCase();
    let score = 0;
    if (/like/.test(name)) score += 4;
    if (/view/.test(name)) score += 3;
    if (/follower|subscriber/.test(name)) score += 2;
    if (/comment/.test(name)) score += 2;
    if (/share/.test(name)) score += 1;
    if (Number(s.refill) === 1) score += 1;
    if (s.speed_hint && /min/i.test(s.speed_hint)) score += 1;
    return { ...s, score };
  }).sort((a, b) => b.score - a.score || a.price_per_1k - b.price_per_1k);

  const suggestions = scored.slice(0, 6).map((s) => {
    const reasons = [];
    if (/like/.test(s.name)) reasons.push('Works on selected posts');
    if (/view/.test(s.name)) reasons.push('Works on videos and Reels');
    if (Number(s.refill) === 1) reasons.push('Refill supported');
    reasons.push(`₹${s.price_per_1k.toFixed(2)} per 1,000`);
    return {
      id: s.id,
      name: s.name,
      category: s.category,
      price_per_1k: s.price_per_1k,
      min: s.min,
      max: s.max,
      refill: Number(s.refill),
      speed_hint: s.speed_hint,
      reason: reasons.join(' · '),
      supports_content: /like|view|comment|share/i.test(s.name),
    };
  });
    return res.json({ platform, suggestions });
});

export default r;
