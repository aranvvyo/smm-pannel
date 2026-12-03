// "Popular" category: services ranked by real recent customer orders.
//
// Ranking uses only the orders table (no estimates): distinct customers first,
// then order count, then the most recent order. Cancelled, refunded and failed
// orders do not count as demand. Visibility, price and stock checks still apply
// in the catalog, so a popular service that cannot be sold is never shown.

export const POPULAR_CATEGORY_ID = -1;
export const POPULAR_WINDOW_DAYS = 30;
export const POPULAR_LIMIT = 12;
const CANDIDATE_LIMIT = 200; // enough candidates that hidden ones do not empty the list
const EXCLUDED_STATUSES = ['CANCELED', 'REFUNDED', 'FAILED'];

// Returns service ids, most popular first. Pure read; never writes.
export function popularServiceIds(db, { now = Date.now(), days = POPULAR_WINDOW_DAYS } = {}) {
  const since = now - days * 24 * 60 * 60 * 1000;
  const placeholders = EXCLUDED_STATUSES.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT service_id, COUNT(*) AS orders_count, COUNT(DISTINCT user_id) AS customers, MAX(created_at) AS last_at
       FROM orders
      WHERE service_id IS NOT NULL AND created_at >= ? AND status NOT IN (${placeholders})
      GROUP BY service_id
      ORDER BY customers DESC, orders_count DESC, last_at DESC, service_id ASC
      LIMIT ?`
  ).all(since, ...EXCLUDED_STATUSES, CANDIDATE_LIMIT);
  return rows.map((r) => Number(r.service_id));
}
