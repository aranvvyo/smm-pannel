// Shared HTTP helper for Creator Studio data providers.
//
//  * One timeout per attempt (default 9 s).
//  * At most two retries, and only for 429, 5xx and network/abort errors.
//  * A 401/403/404 is a real answer and is returned immediately.
//  * The request URL is never logged: it can carry API keys.
//  * Errors are tagged with a code the studio route maps to a clear message.

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function numberOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export async function getJson(url, {
  headers = {},
  retries = 2,
  timeoutMs = 9000,
  fetchImpl = globalThis.fetch,
} = {}) {
  let attempt = 0;
  for (;;) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(url, {
        signal: ctrl.signal,
        headers: { accept: 'application/json', ...headers },
      });
    } catch (err) {
      clearTimeout(timer);
      if (attempt >= retries) {
        const e = new Error(err?.name === 'AbortError' ? 'timeout' : 'network error');
        e.code = err?.name === 'AbortError' ? 'TIMEOUT' : 'PROVIDER';
        throw e;
      }
      await sleep(400 * (2 ** attempt));
      attempt += 1;
      continue;
    }
    clearTimeout(timer);
    if (res.status === 429) {
      const after = Number(res.headers.get('retry-after'));
      if (attempt >= retries) {
        const e = new Error('rate-limited');
        e.code = 'RATE_LIMIT';
        e.retryAfterMs = Number.isFinite(after) && after > 0 ? after * 1000 : 0;
        throw e;
      }
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 3000) : 400 * (2 ** attempt));
      attempt += 1;
      continue;
    }
    if (res.status >= 500) {
      if (attempt >= retries) { const e = new Error(`provider status ${res.status}`); e.code = 'PROVIDER'; throw e; }
      await sleep(400 * (2 ** attempt));
      attempt += 1;
      continue;
    }
    if (res.status === 401 || res.status === 403) { const e = new Error('provider credentials rejected'); e.code = 'AUTH'; throw e; }
    if (res.status === 402) { const e = new Error('provider credits exhausted'); e.code = 'CREDITS'; throw e; }
    if (res.status === 404) { const e = new Error('profile not found'); e.code = 'NOT_FOUND'; throw e; }
    if (!res.ok) { const e = new Error(`provider status ${res.status}`); e.code = 'PROVIDER'; throw e; }
    try {
      return await res.json();
    } catch {
      const e = new Error('provider returned invalid JSON'); e.code = 'PROVIDER'; throw e;
    }
  }
}
