// ---------------------------------------------------------------------------
// Live supplier balances for the admin dashboard. Read-only: calls each active
// provider's balance() and never writes a balance or a price. Results are cached
// briefly so frequent dashboard polling does not hammer supplier APIs. A failed
// provider is reported with its error, never with a made-up number.
// ---------------------------------------------------------------------------
import { createAdapter } from './provider.js';

const TTL_MS = 60_000;
let cache = { at: 0, rows: null };

export async function liveSupplierBalances(db, { now = Date.now(), ttlMs = TTL_MS, adapterFor = createAdapter } = {}) {
  if (cache.rows && now - cache.at < ttlMs) return { providers: cache.rows, cached: true, checked_at: cache.at };
  const providers = db.prepare('SELECT * FROM providers WHERE active=1 ORDER BY id').all();
  const rows = await Promise.all(providers.map(async (p) => {
    try {
      const out = await adapterFor(p.adapter, p).balance();
      const balance = Number(out?.balance ?? out);
      if (!Number.isFinite(balance)) throw new Error('Supplier returned no balance.');
      return { id: p.id, name: p.name, balance, currency: String(out?.currency || p.currency || 'USD'), error: null };
    } catch (e) {
      // The provider's own error text is NOT shown: it can echo keys or URLs.
      void e;
      return { id: p.id, name: p.name, balance: null, currency: p.currency || 'USD', error: 'Balance unavailable — check this supplier connection.' };
    }
  }));
  cache = { at: now, rows };
  return { providers: rows, cached: false, checked_at: now };
}

// Test hook: forget the cached result.
export function resetSupplierBalanceCache() { cache = { at: 0, rows: null }; }
