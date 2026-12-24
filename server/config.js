import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isPlaceholderAdmin } from './lib/security.js';
import { parseAllowlist } from './lib/ipGuard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const port = parseInt(process.env.PORT || '3000', 10);

// The development default secret is public. A cookie signed with it can be
// forged, so it is never used in production.
const DEV_DEFAULT_SECRET = 'instasmm-local-dev-secret-change-me';
const sessionSecretFile = process.env.SESSION_SECRET_FILE
  ? path.resolve(process.env.SESSION_SECRET_FILE)
  : path.resolve(__dirname, '..', 'data', 'session-secret.key');

// Session signing secret, resolved in this order:
//   1. SESSION_SECRET from the environment (when it is not the dev default)
//   2. the saved secret file (data/session-secret.key)
//   3. a new random secret, saved to that file with mode 600
// A random secret is as safe as a configured one. Only a missing value or the
// public default is unsafe — and that must NOT stop the server: a boot crash
// takes the whole panel down for every customer. It is fixed and logged here.
function resolveSessionSecret() {
  const isProd = process.env.NODE_ENV === 'production';
  const fromEnv = String(process.env.SESSION_SECRET || '').trim();
  if (fromEnv && fromEnv !== DEV_DEFAULT_SECRET) {
    if (fromEnv.length < 32) {
      console.warn('[security] SESSION_SECRET is shorter than 32 characters. Use a longer random value.');
    }
    return fromEnv;
  }
  if (!isProd) {
    if (fromEnv) return fromEnv;
    return DEV_DEFAULT_SECRET;
  }
  if (fromEnv === DEV_DEFAULT_SECRET) {
    console.warn('[security] SESSION_SECRET is the public development default and is ignored. The server uses a saved random secret instead.');
  } else {
    console.warn('[security] SESSION_SECRET is not set. The server uses a saved random secret instead of stopping.');
  }
  try {
    if (existsSync(sessionSecretFile)) {
      const saved = readFileSync(sessionSecretFile, 'utf8').trim();
      if (saved.length >= 32 && saved !== DEV_DEFAULT_SECRET) {
        console.log(`[security] Session secret loaded from ${path.relative(rootDir, sessionSecretFile)}.`);
        return saved;
      }
    }
    const generated = randomBytes(48).toString('hex');
    mkdirSync(path.dirname(sessionSecretFile), { recursive: true });
    writeFileSync(sessionSecretFile, generated + '\n', { mode: 0o600 });
    try { chmodSync(sessionSecretFile, 0o600); } catch { /* best effort on odd filesystems */ }
    console.warn(`[security] Generated a random session secret and saved it to ${path.relative(rootDir, sessionSecretFile)} (mode 600). Keep this file: deleting it signs every user out. To manage the secret yourself, set SESSION_SECRET (32+ characters) in the host environment.`);
    return generated;
  } catch (err) {
    console.error('[security] Could not read or write the session secret file:', String(err?.message || '').slice(0, 160));
    console.warn('[security] This run uses a random in-memory secret. Set SESSION_SECRET (32+ characters) in the host environment so sessions survive a restart.');
    return randomBytes(48).toString('hex');
  }
}

const sessionSecret = resolveSessionSecret();

// Admin credentials are read from the environment (never hardcoded in this
// file or committed to git). An account is only enabled when BOTH its email and
// password are set. Emails are normalized to lowercase to match login handling.
// Refused admin credentials stay private to this module. They are only ever
// compared with a typed password (see refusedAdminPasswordMatches) so the owner
// gets a clear message instead of a bare "Forbidden".
const refusedAdminPasswords = new Map();
export function refusedAdminPasswordMatches(email, password) {
  const stored = refusedAdminPasswords.get(String(email || '').trim().toLowerCase());
  if (typeof stored !== 'string' || typeof password !== 'string' || stored.length !== password.length) return false;
  let diff = 0;
  for (let i = 0; i < stored.length; i++) diff |= stored.charCodeAt(i) ^ password.charCodeAt(i);
  return diff === 0;
}

function adminAccountsFromEnv() {
  const accounts = [
    [process.env.ADMIN_EMAIL_1 || process.env.ADMIN_EMAIL, process.env.ADMIN_PASSWORD_1 || process.env.ADMIN_PASSWORD],
    [process.env.ADMIN_EMAIL_2, process.env.ADMIN_PASSWORD_2],
    [process.env.ADMIN_EMAIL_3, process.env.ADMIN_PASSWORD_3],
  ];
  const admins = {};
  const disabled = [];
  // Explicit NODE_ENV=production only: test suites leave it unset and must keep
  // their fixture admins. A production host that forgets NODE_ENV=production
  // still gets the boot warning from index.js, but is not the target case here.
  const prod = process.env.NODE_ENV === 'production';
  // Hosting panels often keep stray spaces or wrapping quotes from a pasted value.
  const tidy = (v) => String(v ?? '').trim().replace(/^(["'])(.*)\1$/s, '$2').trim();
  for (const [rawEmail, rawPassword] of accounts) {
    const email = tidy(rawEmail);
    const password = tidy(rawPassword);
    if (email && password && String(email).includes('@')) {
      const clean = String(email).trim().toLowerCase();
      if (prod && isPlaceholderAdmin(clean, password)) {
        disabled.push(clean);
        refusedAdminPasswords.set(clean, String(password));
        continue;
      }
      // Admin credentials are high-value: a password under 12 characters is
      // refused in production, the same way a placeholder one is.
      if (prod && String(password).length < 12) {
        disabled.push(clean);
        refusedAdminPasswords.set(clean, String(password));
        continue;
      }
      admins[clean] = String(password);
      // Host log only: which admins are enabled and how long each password is,
      // so a mismatch with what you type can be spotted. Never the password.
      console.log(`[security] Admin enabled: ${clean} (password length ${String(password).length})`);
    }
  }
  if (disabled.length) {
    // Never print the password — only the email that was refused.
    console.warn(`[security] Refused ${disabled.length} admin account(s) with a placeholder/test password or fewer than 12 characters in production: ${disabled.join(', ')}`);
  }
  return { admins, disabled };
}

const adminConfig = adminAccountsFromEnv();

// ---------------------------------------------------------------------------
// Server configuration. Admin credentials are immutable by design — they can
// ONLY be changed here in the codebase (never through the UI).
// ---------------------------------------------------------------------------
export const config = {
  nodeEnv: process.env.NODE_ENV || 'production',
  port,
  // Root of the project
  rootDir,
  // Where the compiled React SPA lives (produced by `npm run build`)
  clientDir: path.resolve(__dirname, '..', 'client', 'dist'),
  dbFile: process.env.DB_FILE || path.resolve(__dirname, '..', 'data', 'instasmm.db'),
  // Optional optional admin 2FA: a base-32 TOTP secret (authenticator app).
  // When set, every admin sign-in also needs the current 6-digit code.
  adminTotpSecret: String(process.env.ADMIN_TOTP_SECRET || '').replace(/\s+/g, ''),
  sessionSecret,
  sessionSecretFile,
  sessionTtlMs: parseInt(process.env.SESSION_TTL_MS || String(1000 * 60 * 60 * 24 * 30), 10), // ~30 days persistent
  // Admin sessions are short: 12 hours by default. A stolen admin cookie dies
  // quickly, and the owner signs in again with 2FA.
  adminSessionTtlMs: parseInt(process.env.ADMIN_SESSION_TTL_MS || String(1000 * 60 * 60 * 12), 10),
  // Optional admin network allowlist (ADMIN_IP_ALLOWLIST=112.79.12.215,10.0.0.0/8).
  // When it is not empty, admin sign-in and every admin API call must come
  // from a listed address. Empty = no restriction.
  adminIpAllowlist: parseAllowlist(process.env.ADMIN_IP_ALLOWLIST || ''),
  // Set ADMIN_TRUST_PROXY_HEADERS=1 when the host is behind a proxy (Render,
  // nginx) so the real client address is read from X-Forwarded-For for the
  // allowlist and ban checks. Off by default: a header is attacker-controlled.
  trustProxyHeaders: process.env.ADMIN_TRUST_PROXY_HEADERS === '1',

  // Public base URL — used for Apirone callback URLs and QR codes.
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || `http://localhost:${port}`).replace(/\/+$/, ''),

  // Platform branding
  brand: {
    name: 'InstaSMM',
    domain: 'instasmm.store',
  },

  // Admin owner accounts. Credentials come ONLY from environment variables —
  // never from the codebase (a committed admin password would leak on GitHub):
  //   ADMIN_EMAIL_1 / ADMIN_PASSWORD_1   primary owner (also ADMIN_EMAIL short forms)
  //   ADMIN_EMAIL_2 / ADMIN_PASSWORD_2   optional second owner
  // Emails on this list are Admins; every other email is a Client. When no
  // accounts are configured the instance boots with NO admins (secure default);
  // you must set these in your shell (local) or Render's environment.
  admins: adminConfig.admins,
  // Emails refused at boot because they used test/placeholder credentials.
  disabledPlaceholderAdmins: adminConfig.disabled,

  // Default settings merged on first boot (admin can tweak via settings table)
  defaultSettings: {
    exchange_rate: 100,      // 1 USD = 100 INR
    deposit_timeout_hours: 24,
    // DEFAULT OFF: a created invoice must NEVER auto-confirm by itself.
    // Turning this on is an explicit admin choice to simulate a payment
    // landing for demo/testing — it is not a substitute for a real payment.
    demo_auto_confirm: '0',
    demo_confirm_seconds: '8',
    demo_payout_seconds: '6', // demo provider simulate latency
    // Deposit maintenance (see server/lib/depositMaintenance.js). Seeded only
    // when missing, so a restart never overwrites a stored switch.
    // INR: ON by default — automatic verification is not yet confirmed.
    // Crypto: OFF by default — the existing crypto flow stays open.
    maint_inr_enabled: '1',
    maint_inr_message: '',
    maint_inr_version: '0',
    maint_crypto_enabled: '0',
    maint_crypto_message: '',
    maint_crypto_version: '0',
    // Global default markup applied to freshly-synced provider services
    // (per-service markup overrides; per-provider markup overrides global).
    global_markup_type: 'percent',
    global_markup_value: '35',
    // Support channels — OUR OWN contacts only. Empty until an admin fills
    // them in Settings. Never a supplier's channel.
    support_email: '',
    support_whatsapp: '',
    support_telegram: '',
    support_phone: '',
    // Discord user ID for the floating support button (17–20 digits). Admin can
    // change or clear it in Settings → Support channels.
    support_discord_user_id: '1366824047534542910',
    // INR payment confirmations (customer pressed "I Have Paid") post to this
    // Discord channel through the existing Discord bot (Admin → Discord Integration).
    discord_logs_inr_enabled: '1',
    discord_logs_inr_channel_id: '1578146416071548989',
    // Customer notice popup on order, and the temporary Instagram follower refill block.
    // Edited by the admin in Settings → Order notice.
    order_notice_enabled: '1',
    order_notice_title: 'Please read before you order',
    order_notice_message: 'Some services are temporarily limited. Check the service details before you place your order.',
    ig_refill_block_enabled: '1',
    ig_refill_block_message: 'Buy Refill Service to avoid unstableilty and all like that',
  },

  // Apirone base URL (self-hosted or apirone.com). Credentials come from
  // the environment (APIRONE_ACCOUNT_ID / APIRONE_TRANSFER_KEY — authoritative
  // while non-blank) or from the settings table (Admin → Settings, the fallback).
  // These environment variables are read directly at runtime and used server-side
  // only. They are NEVER stored in the database, never serialized into any
  // API response, and never logged. The settings table provides a manual
  // override/backup, never an authoritative source in production.
  apirone: {
    apiUrl: process.env.APIRONE_API_URL || 'https://apirone.com',
    // Direct environment overrides of what the admin can edit in Settings:
    // only the UI can modify the settings table, but the environment is the
    // source of truth in production. Blank environment vars fall back to the
    // stored settings (so manually entered credentials survive restarts).
  },

  // Environment-managed SMM supplier (THEMAINSMMPROVIDER_*). When BOTH the
  // URL and the key are non-empty, the server boot ensures a matching
  // provider row exists (server/lib/managedProvider.js) so supplier
  // credentials survive restarts and redeployments without manual re-entry.
  // Blank values are a complete no-op — stored provider configuration is
  // never touched. The key is used server-side only: never logged, never
  // serialized to any response.
  managedProvider: {
    apiUrl: String(process.env.THEMAINSMMPROVIDER_API_URL || '').trim(),
    apiKey: String(process.env.THEMAINSMMPROVIDER_API_KEY || '').trim(),
  },

  // INSTA SMM GATEWAY (VC Gateway backend). Secrets are read from the
  // environment only — never hardcoded, logged, or sent to the browser.
  //   VCGETAWAY_API_KEY        — server-side only (Render env)
  //   VCGETAWAY_API_URL        — documented: https://vcgatewaypro.com/payment_api.php
  //   VCGETAWAY_WEBHOOK_SECRET — empty: no webhook is documented yet
  //   VCGETAWAY_UPI_ID         — optional override of the documented UPI ID
  // Automatic verification is NOT implemented: the provider's verification
  // contract is undocumented, so automatic crediting stays disabled.
  // Discord buttons on INR payment alerts (server/routes/discordInteractions.js).
  //   DISCORD_PUBLIC_KEY      — application public key (Developer Portal → General Information)
  //   DISCORD_INR_ADMIN_IDS   — comma-separated Discord user IDs allowed to press the buttons
  discordInteractions: {
    publicKey: String(process.env.DISCORD_PUBLIC_KEY || '').trim().toLowerCase(),
    adminUserIds: String(process.env.DISCORD_INR_ADMIN_IDS || '')
      .split(',').map((x) => x.trim()).filter((x) => /^\d{17,20}$/.test(x)),
  },
  vcGetaway: {
    apiKey: String(process.env.VCGETAWAY_API_KEY || '').trim(),
    apiUrl: String(process.env.VCGETAWAY_API_URL || 'https://vcgatewaypro.com/payment_api.php').trim(),
    webhookSecret: String(process.env.VCGETAWAY_WEBHOOK_SECRET || '').trim(),
    // Receiving UPI for manual INR deposits. VCGETAWAY_UPI_ID, when set on the server, overrides this.
    upiId: String(process.env.VCGETAWAY_UPI_ID || 'mahaloot.store.singh@fam').trim(),
    // Automatic wallet crediting from a verified provider status. This flag is
    // necessary but NOT sufficient: crediting also requires a confirmed
    // verification contract in vcGatewayAdapter.js. Keep false until both are
    // reviewed and tested.
    autoCreditEnabled: false,
  },

  // `common` coins are shown directly on the deposit page; the rest sit behind "Other".
  // The four coins shown on the withdrawal page, the dashboard and in admin balance
  // checks. Kept in one place so the UI and the server agree.
  topCryptos: ['LTC', 'BTC', 'TRC20_USDT', 'BEP20_USDT'],
  depositCryptos: [
    { id: 'LTC', label: 'Litecoin', short: 'LTC', net: 'LTC', hot: true, common: true },
    { id: 'BTC', label: 'Bitcoin', short: 'BTC', net: 'BTC', hot: false, common: true },
    { id: 'TRC20_USDT', label: 'Tether USD (TRC20)', short: 'USDT TRC20', net: 'TRON', hot: false, common: true },
    { id: 'BEP20_USDT', label: 'Tether USD (BEP20)', short: 'USDT BEP20', net: 'BSC', hot: false, common: true },
    { id: 'ERC20_USDT', label: 'Tether USD (ERC20)', short: 'USDT ERC20', net: 'ETH', hot: false, common: false },
    { id: 'BCH', label: 'Bitcoin Cash', short: 'BCH', net: 'BCH', hot: false, common: false },
    { id: 'DOGE', label: 'Dogecoin', short: 'DOGE', net: 'DOGE', hot: false, common: false },
    { id: 'TRX', label: 'TRON', short: 'TRX', net: 'TRON', hot: false, common: false },
    { id: 'GRAM', label: 'GRAM', short: 'GRAM', net: 'GRAM', hot: false, common: false },
    { id: 'TRC20_USDC', label: 'USD Coin (TRC20)', short: 'USDC TRC20', net: 'TRON', hot: false, common: false },
    { id: 'ERC20_USDC', label: 'USD Coin (ERC20)', short: 'USDC ERC20', net: 'ETH', hot: false, common: false },
    { id: 'TON_USDT', label: 'USDT (TON)', short: 'USDT TON', net: 'TON', hot: false, common: false },
  ],
};
