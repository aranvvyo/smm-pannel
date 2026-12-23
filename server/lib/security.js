import { createHmac, timingSafeEqual } from 'node:crypto';

// ---------------------------------------------------------------------------
// Small, dependency-free security helpers: TOTP (for optional admin 2FA) and
// the production guard against test/placeholder admin credentials.
// Kept free of app imports so config.js can use it without a cycle.
// ---------------------------------------------------------------------------

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(input) {
  const s = String(input || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  if (!s) return Buffer.alloc(0);
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s) {
    const idx = B32.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totpCode(secret, now = Date.now(), step = 30, digits = 6) {
  const key = base32Decode(secret);
  if (!key.length) return null;
  const counter = Math.floor(now / 1000 / step);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const h = createHmac('sha1', key).update(buf).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

// Accept the current code and one step either side (clock drift).
export function verifyTotp(secret, code, now = Date.now()) {
  const c = String(code || '').replace(/\s+/g, '');
  if (!secret || !/^\d{6}$/.test(c)) return false;
  const a = Buffer.from(c);
  for (const d of [-1, 0, 1]) {
    const t = totpCode(secret, now + d * 30000);
    if (t && t.length === a.length && timingSafeEqual(Buffer.from(t), a)) return true;
  }
  return false;
}

export function isValidTotpSecret(secret) {
  const s = String(secret || '').replace(/\s+/g, '');
  return s.length >= 16 && /^[A-Z2-7]+=*$/i.test(s) && base32Decode(s).length >= 10;
}

// ---------------------------------------------------------------------------
// Placeholder / test admin credentials. Test scripts and local runs use
// these; a production host must never accept them.
// ---------------------------------------------------------------------------
const PLACEHOLDER_PASSWORDS = new Set([
  'password', 'password123', 'admin', 'admin123', 'changeme', 'change-me',
  'test', 'test123', 'test-password-only', 'localtest123', 'demo123', 'instasmm',
  '123456', '12345678', 'qwerty', 'secret',
]);

const PLACEHOLDER_EMAIL = /@(example\.(test|com|org|net)|test\.invalid|invalid|localhost)$/i;

export function isPlaceholderAdmin(email, password) {
  const e = String(email || '').trim().toLowerCase();
  const p = String(password || '');
  if (!e || !p) return false;
  if (PLACEHOLDER_EMAIL.test(e)) return true;
  return PLACEHOLDER_PASSWORDS.has(p.toLowerCase());
}
