import observationRoutes from './routes/admin.observation.js';
import express from 'express';
import cookieParser from 'cookie-parser';
import { existsSync } from 'node:fs';
import { config } from './config.js';
import { getDb, getSetting, setSetting, checkDbHealth } from './db.js';
import { createHash } from 'node:crypto';
import { startOrderTicker } from './lib/orderRouter.js';
import { startProviderAutoSync } from './lib/providerAutoSync.js';
import { setupPaymentSimulator, setupApironeMonitor } from './lib/apirone.js';
import { startInrVerificationPoller } from './lib/inrVerification.js';
import { bootstrapManagedProvider } from './lib/managedProvider.js';

// Adapter registration (side-effect imports).
import './lib/providers/demo.js';
import './lib/providers/smmpost.js';

import publicRoutes from './routes/public.js';
import clientAuthRoutes from './routes/client.auth.js';
import clientServiceRoutes from './routes/client.services.js';
import clientOrderRoutes, { quoteRouter } from './routes/client.orders.js';
import clientWalletRoutes from './routes/client.wallet.js';
import clientInrDepositRoutes from './routes/client.inrDeposits.js';
import clientTicketRoutes from './routes/client.tickets.js';
import clientNotifRoutes from './routes/client.notifications.js';
import clientCreatorStudioRoutes from './routes/client.creatorStudio.js';

import adminAuthRoutes from './routes/admin.auth.js';
import adminUserRoutes from './routes/admin.users.js';
import adminServiceRoutes from './routes/admin.services.js';
import adminProviderRoutes from './routes/admin.providers.js';
import adminOrderRoutes from './routes/admin.orders.js';
import adminOrderRecoveryRoutes from './routes/admin.orderRecovery.js';
import adminCouponRoutes from './routes/admin.coupons.js';
import { dashboardRouter, depositsRouter } from './routes/admin.finance.js';
import adminTicketRoutes from './routes/admin.tickets.js';
import adminLogRoutes from './routes/admin.logs.js';
import adminSettingsRoutes from './routes/admin.settings.js';
import adminBackupRoutes from './routes/admin.backup.js';
import adminRefundCandidateRoutes from './routes/admin.refundCandidates.js';
import adminServiceHealthRoutes from './routes/admin.serviceHealth.js';
import adminPricingRoutes from './routes/admin.pricing.js';
import clientPolygonRoutes from './routes/client.polygonDeposits.js';
import adminPolygonRoutes from './routes/admin.polygonDeposits.js';
import currencyRatesRoutes from './routes/currencyRates.js';
import adminDiscordLogsRoutes from './routes/admin.discordLogs.js';
import adminIntegrationsRoutes from './routes/admin.integrations.js';
import { applyRuntime as applyStudioProviderRuntime } from './lib/studioProviderAdmin.js';
import { setSecurityListener } from './middleware/auth.js';
import { onSecurityEvent, startDiscordWorker, encryptStoredTokenIfPlain } from './lib/discordLogs.js';
import { getBackupService } from './lib/dbBackupRuntime.js';
import { installStartupGuard } from './lib/startupGuard.js';
import { startKeepAlive } from './lib/keepAlive.js';
import { applySeo, readIndexHtml } from './lib/seoMeta.js';
import adminWithdrawRoutes from './routes/admin.withdraw.js';
import adminSecurityRoutes from './routes/admin.security.js';
import adminSupplierQueueRoutes from './routes/admin.supplierQueue.js';
import adminInrDepositRoutes from './routes/admin.inrDeposits.js';
import adminDepositMaintenanceRoutes from './routes/admin.depositMaintenance.js';
import depositStatusRoutes from './routes/depositStatus.js';
import webhooks from './routes/webhooks.js';
import discordInteractionRoutes from './routes/discordInteractions.js';
import youpiWebhook from './routes/youpi.js';
import { initializeYoupi } from './lib/youpi.js';
import autoInrWebhook from './routes/autoInr.js';
import { initializeAutoInr, startAutoInrReconciler } from './lib/autoInr.js';

const app = express();
// Registered before any database or service starts: a fatal error becomes one
// readable log line and a repeat-start check flags a crash loop.
const startupGuard = installStartupGuard({ stateFile: `${config.rootDir}/data/startup-state.json` });
app.get('/healthz', (_req, res) => res.type('text/plain').set('Cache-Control', 'no-store').send('ok'));
// Readiness: the process is up AND the database answers. A failing database
// returns 503 so the host's health check sees the difference.
app.get('/readyz', (_req, res) => {
  const health = checkDbHealth();
  res.status(health.ok ? 200 : 503)
    .type('text/plain')
    .set('Cache-Control', 'no-store')
    .send(health.ok ? 'ready' : 'database unavailable');
});
app.disable('x-powered-by');

// Baseline security headers (dependency-free, applied to every
// response including static assets).
//
// The Content-Security-Policy below starts in REPORT-ONLY mode: the browser
// reports violations in its console but blocks nothing, so the site cannot
// break. Review the reports, then switch the header name to
// `Content-Security-Policy` to enforce it. Inline styles and the two inline
// scripts in client/index.html need 'unsafe-inline' until they are moved out.
const CSP_REPORT_ONLY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://www.googletagmanager.com https://www.googleadservices.com https://googleads.g.doubleclick.net",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https://www.google-analytics.com https://*.google-analytics.com https://www.googletagmanager.com https://googleads.g.doubleclick.net",
  "frame-src https://www.googletagmanager.com https://td.doubleclick.net",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy-Report-Only', CSP_REPORT_ONLY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (config.nodeEnv === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  next();
});

// Session-carrying responses must never be cached by a proxy or the browser.
app.use(['/api/admin', '/api/auth'], (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// --- webhooks first (they need the RAW body, not the JSON parser) ---
app.use('/webhooks', webhooks);
// Discord button clicks (signature-checked over the raw body).
app.use('/api/discord/interactions', discordInteractionRoutes);
initializeYoupi(getDb());
initializeAutoInr(getDb());
app.use('/api/youpi-webhook', youpiWebhook);
app.use('/api/auto-inr-webhook', autoInrWebhook);

app.use(cookieParser());
app.use(express.json({ limit: '1mb' }));

// --- CSRF defense-in-depth (Task 17). Cookies are SameSite=strict; this is a
// second line for any same-site-settings change: for a JSON/POST mutation the
// browser's Origin header MUST match the Host header. Attackers cannot spoof
// Origin — only the victim site can produce a matching one. Requests without
// an Origin (curl, scripted tools) are unaffected. ---
app.use('/api', (req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (!origin) return next(); // no browser context (curl, Postman) — cookie still SameSite-gated
  let originHost;
  try { originHost = new URL(origin).host; } catch { return next(); }
  // A reverse proxy (Render, Cloudflare, a preview tunnel) may present a
  // different Host than the public Origin the browser sends. Trust the
  // operator-configured public origin and the proxy's forwarded host as well,
  // otherwise every mutation 403s behind such a proxy. Any other origin is
  // still rejected, so the CSRF protection is unchanged.
  let publicHost = '';
  try { publicHost = new URL(config.publicBaseUrl).host; } catch { /* not configured */ }
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const host = String(req.headers.host || '');
  if (host !== originHost && originHost !== publicHost && originHost !== forwardedHost) {
    return res.status(403).json({ error: 'Cross-origin request rejected.' });
  }
  return next();
});

// --- public + client API ---
app.use('/api', publicRoutes);
app.use('/api/auth', clientAuthRoutes);
app.use('/api/services', clientServiceRoutes);
app.use('/api', quoteRouter);               // /api/quote
app.use('/api/orders', clientOrderRoutes);
// INSTA SMM GATEWAY (INR) deposit routes — mounted BEFORE the general
// wallet router so /api/deposits/inr is never captured by the wallet
// router's GET /deposits/:id. (Previously never mounted at all: every
// request fell through to the catch-all and returned "Not found.")
app.use('/api/currency-rates', currencyRatesRoutes);
app.use('/api/deposit-status', depositStatusRoutes);   // public, read-only banner state
app.use('/api/deposits/inr', clientInrDepositRoutes);
app.use('/api/deposits/polygon', clientPolygonRoutes);
app.use('/api', clientWalletRoutes);        // /api/wallet, /api/deposits, /api/cryptos
app.use('/api/tickets', clientTicketRoutes);
app.use('/api/notifications', clientNotifRoutes);
app.use('/api/studio', clientCreatorStudioRoutes);   // Creator Studio profiles + suggestions

// --- admin API. Each router is mounted at its OWN namespace so a broad
// 'GET /:id' in one router can never shadow a specific path in another. ---
app.use('/api/admin/auth', adminAuthRoutes);
app.use('/api/admin/dashboard', dashboardRouter);
// INR manual-verification endpoints — mounted BEFORE the general
// deposits router so /api/admin/deposits/inr is never captured by
// its /:id route.
app.use('/api/admin/deposits/inr', adminInrDepositRoutes);
app.use('/api/admin/deposits/polygon', adminPolygonRoutes);
app.use('/api/admin/deposit-maintenance', adminDepositMaintenanceRoutes);
app.use('/api/admin/deposits', depositsRouter);
app.use('/api/admin/users', adminUserRoutes);
app.use('/api/admin/services', adminServiceRoutes);
app.use('/api/admin/providers', adminProviderRoutes);
app.use('/api/admin/orders', adminOrderRoutes);
app.use('/api/admin/order-recovery', adminOrderRecoveryRoutes);
app.use('/api/admin/refund-candidates', adminRefundCandidateRoutes);
app.use('/api/admin/service-health', adminServiceHealthRoutes);
app.use('/api/admin/pricing', adminPricingRoutes);
app.use('/api/admin/payment-observation', observationRoutes);
app.use('/api/admin/coupons', adminCouponRoutes);
app.use('/api/admin/tickets', adminTicketRoutes);
app.use('/api/admin/logs', adminLogRoutes);
app.use('/api/admin/settings', adminSettingsRoutes);
app.use('/api/admin/backup', adminBackupRoutes);
app.use('/api/admin/discord-logs', adminDiscordLogsRoutes);
app.use('/api/admin/integrations/scrapecreators', adminIntegrationsRoutes);
app.use('/api/admin/security', adminSecurityRoutes);
app.use('/api/admin/withdrawals', adminWithdrawRoutes);
app.use('/api/admin/supplier-queue', adminSupplierQueueRoutes);

// --- 404 for unknown API paths (never leak anything) ---
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

// --- SPA static hosting (built React app) ---
const dist = config.clientDir;
if (existsSync(dist)) {
  app.use(express.static(dist));
  // React Router fallback for client & admin SPA routes. The tags in the
  // served HTML are rewritten per route (title, description, canonical,
  // og/twitter, robots) so crawlers and link unfurlers see the right page
  // even without executing the bundle.
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/webhooks')) return next();
    const html = readIndexHtml(dist + '/index.html');
    if (!html) return res.sendFile(dist + '/index.html');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    return res.send(applySeo(html, req.path));
  });
  console.log(`[instasmm] Serving SPA from ${dist}`);
} else {
  console.log(`[instasmm] SPA not built yet (${dist}). Run: npm run build`);
}

// --- global error handler ---
app.use((err, req, res, next) => {
  console.error('[instasmm] error:', err.message);
  if (res.headersSent) return next(err);
  return res.status(500).json({ error: 'Internal server error.' });
});

// --- boot ---
getDb(); // ensure schema + seed

// Changing an admin password on the host must sign every admin out: the
// fingerprint (a hash, never the password) is compared at each boot.
try {
  const fingerprint = createHash('sha256')
    .update(Object.entries(config.admins).sort(([a], [b]) => a.localeCompare(b)).map(([e, p]) => `${e}:${p}`).join('|'))
    .digest('hex').slice(0, 32);
  const previous = getSetting('admin_credential_fingerprint');
  if (previous && previous !== fingerprint) {
    const info = getDb().prepare("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE role='admin')").run();
    console.log(`[security] Admin credentials changed — ${Number(info?.changes ?? 0)} admin session(s) revoked.`);
  }
  if (!previous || previous !== fingerprint) setSetting('admin_credential_fingerprint', fingerprint);
} catch (e) {
  console.warn('[security] Admin credential fingerprint check skipped:', String(e?.message || '').slice(0, 160));
}

// Security posture at boot. Never prints a password — only the status.
if (!Object.keys(config.admins).length) {
  console.error('[security] No admin account is configured. Set ADMIN_EMAIL_1 / ADMIN_PASSWORD_1 in the host environment.');
} else {
  // Emails only, never a password. The owner can see which address the panel
  // accepts; any other email gets 403 Forbidden at sign-in.
  console.log(`[security] Admin sign-in is enabled for: ${Object.keys(config.admins).join(', ')}`);
}
if (config.disabledPlaceholderAdmins?.length) {
  console.error(`[security] ${config.disabledPlaceholderAdmins.length} admin account(s) were refused because they used test/placeholder credentials: ${config.disabledPlaceholderAdmins.join(', ')}. Set a real email and a strong password.`);
}
if (config.adminTotpSecret) {
  console.log('[security] Admin two-factor authentication is ON (TOTP).');
} else {
  console.log('[security] Admin two-factor authentication is OFF. Set ADMIN_TOTP_SECRET to turn it on.');
}
if (config.adminIpAllowlist.length) {
  console.log(`[security] Admin IP allowlist is ON (${config.adminIpAllowlist.length} rule(s)).`);
  if (!config.trustProxyHeaders) {
    console.warn('[security] The admin IP allowlist is ON but ADMIN_TRUST_PROXY_HEADERS is not 1. Behind nginx every request looks like the proxy address, so admin sign-in answers 403 not allowed. Set ADMIN_TRUST_PROXY_HEADERS=1 and make sure nginx sends X-Forwarded-For.');
  }
} else {
  console.warn('[security] Admin IP allowlist is OFF. Set ADMIN_IP_ALLOWLIST=<your address> to restrict admin access.');
}
console.log(`[security] Admin sessions end after ${Math.round(config.adminSessionTtlMs / 3600000)} hour(s).`);
// ScrapeCreators key saved in the admin panel (encrypted) takes effect at boot,
// before any Creator Studio request. Falls back to SCRAPECREATORS_API_KEY.
try { applyStudioProviderRuntime(getDb()); }
catch (e) { console.warn('[scrapecreators] saved key could not be loaded:', String(e.message).slice(0, 120)); }
// Environment-managed supplier (THEMAINSMMPROVIDER_*). No network calls —
// the catalog is still pulled only via Admin → Providers → Sync Services.
const managedProvider = bootstrapManagedProvider();
if (managedProvider.status === 'error') {
  console.warn('[instasmm] Environment-managed provider NOT configured:', managedProvider.message);
} else if (managedProvider.status !== 'skipped') {
  console.log(`[instasmm] Environment-managed provider ${managedProvider.status} (id ${managedProvider.id}).`);
}
startOrderTicker();
startProviderAutoSync();

// Discord logging. Every instance runs the worker; the outbox lease makes sure one
// event is sent by one instance only. Startup failures never stop the server.
try {
  // Upgrade a token saved by an older version in plain text to an encrypted value.
  if (encryptStoredTokenIfPlain(getDb(), process.env)) {
    console.log('[discord-logs] saved bot token encrypted at rest.');
  }
  setSecurityListener((e) => onSecurityEvent(getDb(), e));
  startDiscordWorker(getDb(), { env: process.env, instanceId: `${process.pid}-${Math.random().toString(36).slice(2, 8)}` });
} catch (e) { console.error('[discord-logs] could not start:', String(e.message).slice(0, 160)); }
// Hourly PostgreSQL backup to Discord. Independent of supplier sync; the first
// run is 2 minutes after boot so the site starts without waiting for it.
try {
  if (String(process.env.BACKUP_SCHEDULER || '').trim().toLowerCase() === 'off') {
    console.log('[instasmm] automatic database backups are off on this instance (BACKUP_SCHEDULER=off). Manual backups still work.');
  } else {
    getBackupService().start({ initialDelayMs: 2 * 60 * 1000 });
  }
} catch (err) {
  console.warn('[instasmm] database backup scheduler not started:', String(err?.message || '').slice(0, 200));
}
startKeepAlive();
setupPaymentSimulator();
setupApironeMonitor();
// Returns null unless automatic INR crediting is allowed (contract confirmed AND
// autoCreditEnabled). Today it always returns null, so no poll runs.
startInrVerificationPoller();
// FamGateway: settle paid orders whose webhook was delayed or lost.
startAutoInrReconciler();

const server = app.listen(config.port, process.env.HOST || '127.0.0.1', () => {
  startupGuard.markReady();
  console.log(`\n  ${config.brand.name} ready  →  http://localhost:${config.port}`);
  console.log(`     Client UI & API on the same origin. Admin at /admin`);
  console.log(`     Bound to ${process.env.HOST || '127.0.0.1'}:${config.port}\n`);
});

// A port that is already in use (or a bad bind address) is a startup failure.
// Say so plainly instead of printing an unhandled 'error' event.
server.on('error', (err) => {
  console.error(`[startup] FATAL (http server): ${String(err?.message || err).slice(0, 300)}`);
  console.error(`[startup] The server could not listen on port ${config.port}. Free the port or change PORT, then restart.`);
  process.exit(1);
});
