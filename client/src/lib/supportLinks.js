// Discord support link helpers. Shared by the admin Settings save (server) and
// the client floating button, so both apply the same rules.

export const DISCORD_ID_RE = /^\d{17,20}$/;

// Accepts a bare user ID or a discord.com/users/<id> link. Empty clears it.
export function normalizeDiscordUserId(raw) {
  const v = String(raw ?? '').trim();
  if (!v) return { ok: true, value: '' };
  const id = v.replace(/^https?:\/\/(www\.)?discord\.com\/users\//i, '').replace(/\/+$/, '');
  if (!DISCORD_ID_RE.test(id)) {
    return { ok: false, message: 'Discord user ID must be 17–20 digits. Paste the ID or the discord.com/users/… link.' };
  }
  return { ok: true, value: id };
}

export function discordProfileUrl(id) {
  return DISCORD_ID_RE.test(String(id || '')) ? `https://discord.com/users/${id}` : '';
}

// Client pages that show the button: My Orders, Deposit INR, Support, Notifications.
export const SUPPORT_FAB_PATHS = ['/orders', '/deposit/inr', '/tickets', '/notifications'];

export function showDiscordFab(pathname) {
  return SUPPORT_FAB_PATHS.some((p) => pathname === p || pathname.startsWith(p + '/'));
}
