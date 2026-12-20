// A pasted link must be a single post/video on the chosen platform (never a profile
// page or another site), so a boost cannot be pointed at an unrelated address.
export function contentLinkFor(platform, raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  if (!['http:', 'https:'].includes(u.protocol)) return null;
  const host = u.hostname.replace(/^www\.|^m\./, '').toLowerCase();
  const path = u.pathname;
  let ok = false;
  if (platform === 'instagram') ok = host === 'instagram.com' && /^\/(?:[A-Za-z0-9._]+\/)?(p|reel|reels|tv)\/[A-Za-z0-9_-]+/.test(path);
  else if (platform === 'tiktok') ok = (host === 'tiktok.com' && /^\/@[^/]+\/video\/\d+/.test(path)) || ((host === 'vm.tiktok.com' || host === 'vt.tiktok.com') && path.length > 2) || (host === 'tiktok.com' && /^\/t\/[A-Za-z0-9]+/.test(path));
  else if (platform === 'youtube') ok = (host === 'youtube.com' && (path === '/watch' ? Boolean(u.searchParams.get('v')) : /^\/(shorts|live)\/[A-Za-z0-9_-]{6,}/.test(path))) || (host === 'youtu.be' && path.length > 1);
  if (!ok) return null;
  u.hash = '';
  return u.toString();
}
