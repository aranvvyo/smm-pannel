// Customer notice shown when buying, and the temporary block on Instagram follower
// refill services. Both messages are edited by the admin in Settings.
//
//   order_notice_*       — a popup shown before an order is placed (on/off, title, message).
//   ig_refill_block_*    — while on, Instagram follower services that offer refill
//                          cannot be ordered or refilled. The server enforces this;
//                          the popup only explains it.
//
// Pure helpers plus one settings read. Nothing here changes a price or a balance.

export const SERVICE_TEMPORARILY_UNAVAILABLE = 'SERVICE_TEMPORARILY_UNAVAILABLE';

export const DEFAULT_ORDER_NOTICE = Object.freeze({
  enabled: '1',
  title: 'Please read before you order',
  message: 'Some services are temporarily limited. Check the service details before you place your order.',
});
export const DEFAULT_REFILL_BLOCK = Object.freeze({
  enabled: '1',
  message: 'Instagram Followers with Refill are temporarily unavailable to avoid drops. Please choose a service without refill, or try again later.',
});

export const NOTICE_SETTING_KEYS = Object.freeze([
  'order_notice_enabled', 'order_notice_title', 'order_notice_message',
  'ig_refill_block_enabled', 'ig_refill_block_message',
]);

const MAX_TITLE = 80;
const MAX_MESSAGE = 500;

function readSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  return row ? String(row.value ?? '') : undefined;
}

// Reads the stored values, falling back to the defaults only when a key is missing.
export function noticeSettings(db) {
  const get = (key) => readSetting(db, key);
  const orderEnabled = get('order_notice_enabled');
  const orderTitle = get('order_notice_title');
  const orderMessage = get('order_notice_message');
  const blockEnabled = get('ig_refill_block_enabled');
  const blockMessage = get('ig_refill_block_message');
  return {
    order_notice: {
      enabled: (orderEnabled ?? DEFAULT_ORDER_NOTICE.enabled) === '1',
      title: (orderTitle ?? DEFAULT_ORDER_NOTICE.title).trim(),
      message: (orderMessage ?? DEFAULT_ORDER_NOTICE.message).trim(),
    },
    refill_block: {
      enabled: (blockEnabled ?? DEFAULT_REFILL_BLOCK.enabled) === '1',
      message: (blockMessage ?? DEFAULT_REFILL_BLOCK.message).trim(),
    },
  };
}

// Instagram follower services that offer refill. Matched on the service name and the
// refill flag from the supplier, so a new follower service is covered automatically.
export function isInstagramFollowerRefill(service) {
  if (!service) return false;
  const name = String(service.name || '');
  return /instagram/i.test(name) && /follow/i.test(name) && Number(service.refill) === 1;
}

// Returns { code, message } when this service is temporarily blocked, else null.
export function temporaryBlockFor(db, service) {
  if (!isInstagramFollowerRefill(service)) return null;
  const { refill_block } = noticeSettings(db);
  if (!refill_block.enabled) return null;
  return {
    code: SERVICE_TEMPORARILY_UNAVAILABLE,
    message: refill_block.message || DEFAULT_REFILL_BLOCK.message,
  };
}

// Validates the admin's Settings input before it is stored. Returns { ok, value } or { ok:false, message }.
export function validateNoticeSetting(key, raw) {
  if (key === 'order_notice_enabled' || key === 'ig_refill_block_enabled') {
    const v = String(raw).trim();
    if (v !== '0' && v !== '1') return { ok: false, message: 'Choose on or off.' };
    return { ok: true, value: v };
  }
  if (key === 'order_notice_title') {
    const v = String(raw ?? '').trim();
    if (v.length > MAX_TITLE) return { ok: false, message: `The title must be ${MAX_TITLE} characters or fewer.` };
    return { ok: true, value: v };
  }
  if (key === 'order_notice_message' || key === 'ig_refill_block_message') {
    const v = String(raw ?? '').trim();
    if (v.length > MAX_MESSAGE) return { ok: false, message: `The message must be ${MAX_MESSAGE} characters or fewer.` };
    if (key === 'ig_refill_block_message' && v === '') {
      return { ok: false, message: 'The refill block needs a message the customer can read.' };
    }
    return { ok: true, value: v };
  }
  return { ok: false, message: 'Unknown notice setting.' };
}
