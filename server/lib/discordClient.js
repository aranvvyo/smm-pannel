// ---------------------------------------------------------------------------
// Shared Discord REST helpers (API v10). Used by the database backup and the
// Discord logging integration. Holds no state and reads no configuration, so
// it can be tested without the server environment.
//
//   - Errors never include the bot token or a response body.
//   - Retryable: network errors, timeouts, HTTP 429 and 5xx.
//   - Permanent: HTTP 400, 401, 403, 404 and other 4xx. Never retried.
// ---------------------------------------------------------------------------
export const DEFAULT_API_BASE = 'https://discord.com/api/v10';
export const USER_AGENT = 'DiscordBot (https://instasmm.store, 1.0)';

export class DiscordError extends Error {
  constructor(message, { status = null, retryable = false, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'DiscordError';
    this.status = status;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

// Map Discord HTTP failures to plain-language messages. The response body is
// never copied into the message (it can echo request data).
export function describeDiscordStatus(status) {
  if (status === 400) return 'Discord rejected the message (HTTP 400).';
  if (status === 401) return 'Discord rejected the bot token (HTTP 401). Save a valid bot token.';
  if (status === 403) return 'The bot cannot post and attach files in this channel (HTTP 403). Give it "Send Messages" and "Attach Files" permission.';
  if (status === 404) return 'Discord channel not found (HTTP 404). Check the Channel ID and that the bot is in that server.';
  if (status === 413) return 'Discord refused the file as too large (HTTP 413).';
  if (status === 429) return 'Discord rate limit still active after retries (HTTP 429).';
  if (status >= 500) return `Discord is unavailable (HTTP ${status}).`;
  return `Discord returned HTTP ${status}.`;
}

export function validChannelId(v) {
  return /^\d{17,20}$/.test(String(v || '').trim());
}

export function validBotToken(v) {
  const t = String(v || '').trim();
  return t.length >= 20 && t.length <= 200 && /^[A-Za-z0-9._-]+$/.test(t);
}

// One JSON request to Discord with the bot token. Returns the parsed body.
// Throws DiscordError with status and a retryable flag. `retry_after` from a 429
// is returned in retryAfterMs (the caller applies its own cap).
export async function discordJson({ method, route, token, body, apiBase = DEFAULT_API_BASE, fetchImpl = fetch, timeoutMs = 15000 }) {
  let res;
  try {
    res = await fetchImpl(`${apiBase}${route}`, {
      method,
      headers: {
        Authorization: `Bot ${token}`,
        'User-Agent': USER_AGENT,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new DiscordError(timeout ? 'Discord did not answer in time.' : 'Could not reach Discord.', { retryable: true });
  }
  if (res.ok) {
    try { return await res.json(); } catch { return {}; }
  }
  let retryAfterMs = null;
  if (res.status === 429) {
    let secs = Number(res.headers?.get?.('retry-after'));
    if (!Number.isFinite(secs)) {
      try { secs = Number((await res.json()).retry_after); } catch { secs = NaN; }
    }
    if (Number.isFinite(secs) && secs >= 0) retryAfterMs = Math.round(secs * 1000);
  }
  const retryable = res.status === 429 || res.status >= 500;
  throw new DiscordError(describeDiscordStatus(res.status), { status: res.status, retryable, retryAfterMs });
}
