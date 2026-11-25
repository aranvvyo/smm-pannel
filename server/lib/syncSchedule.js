// ---------------------------------------------------------------------------
// Provider catalog sync schedule. Pure (no database, no network) so it can be
// tested directly.
//
//   PROVIDER_AUTO_SYNC=0            → disable the automatic sync entirely
//   PROVIDER_SYNC_INTERVAL_HOURS=n  → re-sync interval in hours.
//                                     Default 1 (hourly). Accepts fractional
//                                     hours down to 0.25 (15 min), capped at 168.
//                                     Anything non-numeric falls back to 1.
// ---------------------------------------------------------------------------

export const DEFAULT_SYNC_INTERVAL_HOURS = 1;
export const MIN_SYNC_INTERVAL_HOURS = 0.25;
export const MAX_SYNC_INTERVAL_HOURS = 168;

export function resolveSyncIntervalHours(raw) {
  const n = Number(raw);
  if (raw === undefined || raw === null || String(raw).trim() === '' || !Number.isFinite(n)) {
    return DEFAULT_SYNC_INTERVAL_HOURS;
  }
  return Math.min(MAX_SYNC_INTERVAL_HOURS, Math.max(MIN_SYNC_INTERVAL_HOURS, n));
}

export function isAutoSyncDisabled(raw) {
  return String(raw ?? '').trim() === '0';
}
