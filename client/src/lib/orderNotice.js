// Customer-side mirror of server/lib/orderNotice.js. The server is the authority and
// refuses the order again; this only decides which popup to show before the request.

// Returns the message to show when this service is temporarily blocked, else ''.
export function blockMessageFor(service, notice) {
  if (!service || !notice?.refill_block?.enabled) return '';
  const name = String(service.name || '');
  const isIgFollowerRefill = /instagram/i.test(name) && /follow/i.test(name) && Number(service.refill) === 1;
  return isIgFollowerRefill ? (notice.refill_block.message || 'This service is temporarily unavailable.') : '';
}

// The pre-order popup text, or null when no popup is configured.
export function orderNoticeFor(notice) {
  const n = notice?.order_notice;
  if (!n?.enabled || !String(n.message || '').trim()) return null;
  return { title: String(n.title || '').trim() || 'Please read before you order', message: String(n.message).trim() };
}
