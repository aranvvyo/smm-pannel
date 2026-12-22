// Keeps a free-tier host (which sleeps after ~15 idle minutes) awake so the
// hourly backup timer and the order ticker keep running 24/7. It pings this
// site's own public /healthz. Off when there is no public https URL, or when
// KEEP_ALIVE=off. Never sends any data and never logs URLs with secrets.
export function startKeepAlive(env = process.env, fetchImpl = globalThis.fetch, setIv = setInterval) {
  if (String(env.KEEP_ALIVE || '').trim().toLowerCase() === 'off') return null;
  const base = String(env.RENDER_EXTERNAL_URL || env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s/]+$/i.test(base)) return null;
  const minutes = Math.min(14, Math.max(1, Number(env.KEEP_ALIVE_MINUTES) || 10));
  const ping = async () => {
    try { await fetchImpl(`${base}/healthz`, { signal: AbortSignal.timeout(20_000), redirect: 'manual' }); } catch { /* next tick */ }
  };
  const t = setIv(ping, minutes * 60_000);
  if (t && typeof t.unref === 'function') t.unref();
  return t;
}
