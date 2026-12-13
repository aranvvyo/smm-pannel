// ---------------------------------------------------------------------------
// Encryption at rest for small write-only secrets (the Discord bot token).
//
//   - AES-256-GCM, a fresh random 96-bit IV per value, authenticated tag.
//   - The key comes ONLY from the environment (BACKUP_ENCRYPTION_KEY, at least
//     32 characters). It is never stored in the database, never logged and
//     never returned by any API. Without it, secrets cannot be saved.
//   - Stored form: "enc:v1:<iv>.<tag>.<ciphertext>" (base64url parts).
//   - Errors never include the plaintext, the ciphertext or the key.
// ---------------------------------------------------------------------------
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const PREFIX = 'enc:v1:';
const KEY_ENV = 'BACKUP_ENCRYPTION_KEY';
const MIN_KEY_LENGTH = 32;

export class SecretKeyMissingError extends Error {
  constructor() {
    super(`${KEY_ENV} is not set on the server (at least ${MIN_KEY_LENGTH} characters). Add it to the server environment and restart; it is never stored in the database.`);
    this.name = 'SecretKeyMissingError';
    this.code = 'SECRET_KEY_MISSING';
  }
}

export function secretKeyConfigured(env = process.env) {
  return String(env[KEY_ENV] || '').length >= MIN_KEY_LENGTH;
}

function deriveKey(env = process.env) {
  if (!secretKeyConfigured(env)) throw new SecretKeyMissingError();
  return createHash('sha256').update(String(env[KEY_ENV])).digest(); // 32 bytes
}

export function encryptSecret(plaintext, env = process.env) {
  const value = String(plaintext ?? '');
  if (!value) throw new Error('Nothing to encrypt.');
  const key = deriveKey(env);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + [iv, tag, ct].map((b) => b.toString('base64url')).join('.');
}

// Tokens pasted in the admin panel are stored as entered (plain text in the settings
// table, never returned by any API). Values saved earlier in the encrypted form still
// work as long as BACKUP_ENCRYPTION_KEY is present. This reads either form.
export function readSecret(stored, env = process.env) {
  const text = String(stored || "");
  return text.startsWith(PREFIX) ? decryptSecret(text, env) : text;
}

export function decryptSecret(stored, env = process.env) {
  const text = String(stored || '');
  if (!text.startsWith(PREFIX)) throw new Error('Stored secret has an unknown format.');
  const parts = text.slice(PREFIX.length).split('.');
  if (parts.length !== 3) throw new Error('Stored secret has an unknown format.');
  const [iv, tag, ct] = parts.map((p) => Buffer.from(p, 'base64url'));
  // Fixed sizes only: a truncated auth tag would weaken the integrity check.
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Stored secret could not be decrypted (wrong key or corrupted value).');
  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(env), iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch (err) {
    if (err instanceof SecretKeyMissingError) throw err;
    // Generic on purpose: do not reveal whether the key or the data is wrong.
    throw new Error('Stored secret could not be decrypted (wrong key or corrupted value).');
  }
}
