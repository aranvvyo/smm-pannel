import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { hashPassword, verifyPassword } from './lib/passwords.js';
import { createPgBridge } from './lib/pgSync.js';
import { isUniqueViolation } from './lib/pgDialect.js';

// Re-exported for call sites that must treat a duplicate-key error
// identically on both databases (e.g. admin.withdraw.js).
export { isUniqueViolation };

// ---------------------------------------------------------------------------
// Database bootstrap. Uses the built-in node:sqlite (DatabaseSync) so there
// is zero native dependency — installs cleanly anywhere Node 22+ runs.
//
// When DATABASE_URL is set, the SAME synchronous contract is served over
// PostgreSQL (e.g. Neon) by the worker-thread bridge in lib/pgSync.js —
// every route, lib, middleware and test then runs unchanged against
// PostgreSQL. The PostgreSQL path creates a FRESH database from
// schema.pg.sql; existing SQLite data is intentionally not migrated.
// ---------------------------------------------------------------------------

let db = null;

export function getDb() {
  if (db) return db;
  const dbUrl = String(process.env.DATABASE_URL || '').trim();
  if (dbUrl) {
    // ── PostgreSQL via the synchronous worker-thread bridge ──
    try {
      db = createPgBridge(dbUrl);
      const schemaPath = path.join(config.rootDir, 'server', 'schema.pg.sql');
      const schemaSql = readFileSync(schemaPath, 'utf8');
      console.log('[instasmm] Initializing PostgreSQL schema…');
      db.exec(schemaSql);
      console.log('[instasmm] PostgreSQL schema initialized successfully.');
    } catch (err) {
      console.error('[instasmm] CRITICAL: PostgreSQL initialization failed:', err.message);
      throw new Error(`PostgreSQL database initialization failed: ${err.message}. DATABASE_URL is set, so SQLite fallback is disabled. Fix the database connection and restart.`);
    }
  } else {
    // ── SQLite (default, zero-dependency) ──
    // A missing DATABASE_URL in production is a configuration warning, not a
    // crash: the SQLite file may hold live customer data, and refusing to
    // start would take the whole panel down. PostgreSQL is still recommended.
    if (process.env.NODE_ENV === 'production') {
      console.warn(`[instasmm] DATABASE_URL is not set. Using the SQLite file ${config.dbFile}. Keep this folder on persistent storage, and set DATABASE_URL (postgresql://) when you can.`);
    }
    mkdirSync(path.dirname(config.dbFile), { recursive: true });
    db = new DatabaseSync(config.dbFile);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(readFileSync(path.join(config.rootDir, 'server', 'schema.sql'), 'utf8'));
  }
  ensureColumns();
  ensureIpBans();
  ensureSocialAccounts();
  ensureOrderIdempotency();
  backfillPricingCost();
  ensureDefaults();
  seedIfEmpty();
  cleanupDemoProviders();
  enforceAccountSafety();
  return db;
}

// Cheap liveness/readiness probe: does the database answer one query?
// Never throws — the HTTP layer turns a false into a 503.
export function checkDbHealth() {
  try {
    const row = getDb().prepare('SELECT 1 AS ok').get();
    return { ok: Number(row?.ok) === 1, message: '' };
  } catch (err) {
    return { ok: false, message: String(err?.message || 'database unavailable').slice(0, 200) };
  }
}

// ---------------------------------------------------------------------------
// Migrations for databases created before the FINAL IMPLEMENTATION PASS.
// Each column is added only if missing, so old .db files upgrade in place.
// ---------------------------------------------------------------------------
// Non-destructive, idempotent. Existing services keep the cost they already sell at
// (rates were always treated as rupees). A service counts as freshly priced only if its
// supplier synced successfully (last_sync_at). Anything else stays unpriced until the
// next sync, so ordering fails closed. Only NULL rows are touched.
function backfillPricingCost() {
  db.exec('UPDATE services SET cost_inr = provider_rate WHERE cost_inr IS NULL');
  if (db.isPg) {
    db.exec('UPDATE services s SET cost_checked_at = p.last_sync_at FROM providers p WHERE p.id = s.provider_id AND s.cost_checked_at IS NULL AND p.last_sync_at IS NOT NULL');
  } else {
    db.exec('UPDATE services SET cost_checked_at = (SELECT p.last_sync_at FROM providers p WHERE p.id = services.provider_id) WHERE cost_checked_at IS NULL AND (SELECT p.last_sync_at FROM providers p WHERE p.id = services.provider_id) IS NOT NULL');
  }
}

// Blocked admin network addresses (server/lib/ipGuard.js). Portable DDL so it
// is created on SQLite and PostgreSQL alike; existing rows are untouched.
function ensureIpBans() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_ip_bans (
      ip         TEXT PRIMARY KEY,
      reason     TEXT,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER
    )
  `);
}

// Creator Studio connections. Idempotent: existing data is untouched.
function ensureSocialAccounts() {
  if (db.isPg) return; // created by server/schema.pg.sql
  db.exec(`
    CREATE TABLE IF NOT EXISTS social_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      platform TEXT NOT NULL,
      handle TEXT NOT NULL,
      profile_url TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'connecting',
      snapshot_json TEXT,
      content_json TEXT,
      last_synced_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(user_id, platform)
    );
    CREATE INDEX IF NOT EXISTS idx_social_accounts_user ON social_accounts(user_id);
  `);
}

function ensureColumns() {
  if (db.isPg) { ensureColumnsPg(); return; }
  const have = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
  const add = (table, col, ddl) => { if (!have(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`); };

  add('users', 'avatar', 'TEXT');
  add('providers', 'currency', 'TEXT NOT NULL DEFAULT \'USD\'');
  add('providers', 'markup_type', 'TEXT NOT NULL DEFAULT \'percent\'');
  add('providers', 'markup_value', 'REAL NOT NULL DEFAULT 0');
  add('providers', 'last_sync_at', 'INTEGER');
  add('services', 'cost_inr', 'REAL');
  add('services', 'cost_checked_at', 'INTEGER');
  add('providers', 'last_success_at', 'INTEGER');
  add('providers', 'last_error', 'TEXT');

  add('services', 'type', 'TEXT');
  add('services', 'refill', 'INTEGER NOT NULL DEFAULT 0');
  add('services', 'cancel', 'INTEGER NOT NULL DEFAULT 0');
  add('services', 'quality', 'TEXT');

  // Automatic service health (see lib/serviceHealth.js). Additive only: every
  // existing service stays 'live' and nothing is hidden by the migration.
  add('services', 'health_state', "TEXT NOT NULL DEFAULT 'live'");
  add('services', 'health_reason', 'TEXT');
  add('services', 'health_changed_at', 'INTEGER');
  add('services', 'health_reset_at', 'INTEGER');

  add('orders', 'provider_charge', 'REAL');
  add('orders', 'provider_currency', 'TEXT');
  add('orders', 'provider_fx_rate', 'REAL');
  add('orders', 'tracking_synced_at', 'INTEGER');
  add('orders', 'tracking_next_at', 'INTEGER');
  add('orders', 'tracking_fail_count', 'INTEGER NOT NULL DEFAULT 0');
  add('orders', 'tracking_error', 'TEXT');
  add('orders', 'public_count', 'INTEGER');
  add('orders', 'public_count_at', 'INTEGER');
  add('orders', 'provider_meta', 'TEXT');

  add('deposits', 'provider_event', 'TEXT');
  add('deposits', 'confirmed_at', 'INTEGER');

  // Apirone real-payment support: minor units for crypto amounts, currency
  // code as Apirone knows it, and cumulative USD cents credited so far.
  add('deposits', 'amount_minor', 'REAL');
  add('deposits', 'currency_code', 'TEXT');
  add('deposits', 'paid_usd', 'INTEGER NOT NULL DEFAULT 0');
  add('deposits', 'reject_reason', 'TEXT');

  // Verified crypto receipt for honest display: the actual minor units seen
  // on-chain and the last real transaction id (never fabricated).
  add('deposits', 'received_minor', 'REAL');
  add('deposits', 'tx_hash', 'TEXT');

  // Unique constraint: provider order id accepted exactly once (idempotent placement).
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_prov_order ON orders(provider_id, provider_order_id) WHERE provider_order_id IS NOT NULL');

  // Withdrawals: real on-chain hash reported by the gateway (never fabricated).
  add('withdrawals', 'tx_hash', 'TEXT');

  // Security-log detail column (see middleware/auth.js logSecurity):
  // optional audit context — the stated reason, deposit references,
  // amounts — for events that require one. Additive only; existing
  // rows keep NULL and every pre-existing caller is unaffected.
  add('security_logs', 'detail', 'TEXT');
  // Browser/user-agent string for admin sign-ins (Admin → Security).
  add('security_logs', 'ua', 'TEXT');
  // Device label for a live session, so the Security page can show what it is.
  add('sessions', 'user_agent', 'TEXT');

  // Environment-managed SMM supplier flag (see lib/managedProvider.js).
  // Additive only — existing rows default to 0 (admin-managed), which is
  // exactly the pre-existing behavior.
  add('providers', 'env_managed', 'INTEGER NOT NULL DEFAULT 0');

  // INSTA SMM GATEWAY: server-generated order id, unique so one order can
  // never be recorded twice. NULL for legacy manual deposits.
  add('inr_deposits', 'order_id', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_inr_deposits_order ON inr_deposits(order_id) WHERE order_id IS NOT NULL');
  add('inr_deposits', 'expires_at', 'INTEGER');
  // The UPI ID shown on this invoice, fixed at creation so changing the admin UPI ID
  // later never alters an invoice a customer is already paying.
  add('inr_deposits', 'upi_id', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_inr_deposits_order ON inr_deposits(order_id) WHERE order_id IS NOT NULL');

  // Discord log columns added with the admin activity log. Additive only.
  add('discord_outbox', 'channel_id', 'TEXT');
  add('discord_outbox', 'order_id', 'TEXT');
  add('discord_outbox', 'user_id', 'INTEGER');
  db.exec(`
    CREATE TABLE IF NOT EXISTS discord_activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event TEXT NOT NULL,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      guild_id TEXT,
      channel_id TEXT,
      actor TEXT,
      detail TEXT,
      error TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_discord_activity_created ON discord_activity(created_at);
  `);
}

// PostgreSQL twin of ensureColumns: information_schema.columns
// replaces PRAGMA table_info, and ADD COLUMN IF NOT EXISTS makes
// every step idempotent. schema.pg.sql already declares every
// column, so this is a no-op on fresh databases and only matters
// for a PostgreSQL database created by an older schema.
function ensureColumnsPg() {
  const have = (table, col) => db.prepare(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ? AND column_name = ?`
  ).get(table, col);
  const add = (table, col, ddl) => {
    if (!have(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col} ${ddl}`);
  };

  add('users', 'avatar', 'TEXT');
  add('providers', 'currency', 'TEXT NOT NULL DEFAULT \'USD\'');
  add('providers', 'markup_type', 'TEXT NOT NULL DEFAULT \'percent\'');
  add('providers', 'markup_value', 'DOUBLE PRECISION NOT NULL DEFAULT 0');
  add('providers', 'last_sync_at', 'BIGINT');
  add('providers', 'last_success_at', 'BIGINT');
  add('providers', 'last_error', 'TEXT');

  add('services', 'type', 'TEXT');
  add('services', 'refill', 'BIGINT NOT NULL DEFAULT 0');
  add('services', 'cancel', 'BIGINT NOT NULL DEFAULT 0');
  add('services', 'quality', 'TEXT');

  add('services', 'health_state', "TEXT NOT NULL DEFAULT 'live'");
  add('services', 'health_reason', 'TEXT');
  add('services', 'health_changed_at', 'BIGINT');
  add('services', 'health_reset_at', 'BIGINT');

  add('orders', 'provider_charge', 'DOUBLE PRECISION');
  add('orders', 'provider_fx_rate', 'DOUBLE PRECISION');
  add('orders', 'tracking_synced_at', 'BIGINT');
  add('orders', 'tracking_next_at', 'BIGINT');
  add('orders', 'tracking_fail_count', 'INTEGER NOT NULL DEFAULT 0');
  add('orders', 'tracking_error', 'TEXT');
  add('orders', 'public_count', 'BIGINT');
  add('orders', 'public_count_at', 'BIGINT');
  add('orders', 'provider_currency', 'TEXT');
  add('orders', 'provider_meta', 'TEXT');

  add('deposits', 'provider_event', 'TEXT');
  add('deposits', 'confirmed_at', 'BIGINT');

  add('deposits', 'amount_minor', 'DOUBLE PRECISION');
  add('deposits', 'currency_code', 'TEXT');
  add('deposits', 'paid_usd', 'BIGINT NOT NULL DEFAULT 0');
  add('deposits', 'reject_reason', 'TEXT');
  add('deposits', 'received_minor', 'DOUBLE PRECISION');
  add('deposits', 'tx_hash', 'TEXT');

  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_prov_order ON orders(provider_id, provider_order_id) WHERE provider_order_id IS NOT NULL');

  add('withdrawals', 'tx_hash', 'TEXT');
  add('security_logs', 'detail', 'TEXT');
  add('security_logs', 'ua', 'TEXT');
  add('sessions', 'user_agent', 'TEXT');
  add('providers', 'env_managed', 'BIGINT NOT NULL DEFAULT 0');

  // INSTA SMM GATEWAY order id — unique, NULL for legacy manual deposits.
  add('inr_deposits', 'order_id', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_inr_deposits_order ON inr_deposits(order_id) WHERE order_id IS NOT NULL');
  add('inr_deposits', 'expires_at', 'BIGINT');
  add('inr_deposits', 'upi_id', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_inr_deposits_order ON inr_deposits(order_id) WHERE order_id IS NOT NULL');

  add('discord_outbox', 'channel_id', 'TEXT');
  add('discord_outbox', 'order_id', 'TEXT');
  add('discord_outbox', 'user_id', 'INTEGER');
  db.exec(`
    CREATE TABLE IF NOT EXISTS discord_activity (
      id BIGSERIAL PRIMARY KEY,
      event TEXT NOT NULL,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      guild_id TEXT,
      channel_id TEXT,
      actor TEXT,
      detail TEXT,
      error TEXT,
      created_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_discord_activity_created ON discord_activity(created_at);
  `);
}

// Ensure every defaultSetting key exists in the settings table (never drops
// admin-tweaked values).
function ensureOrderIdempotency() {
  if (db.isPg) return; // created by server/schema.pg.sql
  db.exec(`
    CREATE TABLE IF NOT EXISTS order_idempotency (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      idem_key   TEXT NOT NULL,
      order_id   INTEGER REFERENCES orders(id),
      created_at INTEGER NOT NULL,
      UNIQUE(user_id, idem_key)
    );
    CREATE INDEX IF NOT EXISTS idx_order_idem_created ON order_idempotency(created_at);
  `);
}

function ensureDefaults() {
  const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(config.defaultSettings)) ins.run(k, String(v));
  // One-time: environments that booted before the Discord button shipped hold an
  // empty value for it. Fill it with the default once; afterwards the admin can
  // clear it and it stays cleared.
  if (!getSetting('support_discord_user_id_seeded')) {
    if (!String(getSetting('support_discord_user_id') || '').trim()) {
      setSetting('support_discord_user_id', config.defaultSettings.support_discord_user_id);
    }
    setSetting('support_discord_user_id_seeded', '1');
  }
}

export function newId(prefix = '') {
  return prefix + Math.random().toString(36).slice(2, 8).toUpperCase() + Date.now().toString(36).slice(-4).toUpperCase();
}

// ---------------------------------------------------------------------------
// In production (non-SMM_TEST), remove legacy demo provider and its services.
// Orders keep immutable history; provider_id on old orders is set to NULL.
// ---------------------------------------------------------------------------
function cleanupDemoProviders() {
  if (process.env.SMM_TEST === '1') return;
  const demo = db.prepare("SELECT id FROM providers WHERE adapter='demo'").all();
  if (demo.length === 0) return;
  console.log('[instasmm] Cleaning up legacy demo provider(s) in production…');
  // orders.service_id must be detachable (NULL) for history preservation —
  // a database created by an older schema still declares it NOT NULL, which
  // would make the detach UPDATE fail and abort the whole cleanup. Rebuild
  // the table once (only when needed) so the cleanup can proceed.
  ensureServiceIdNullable();
  const ids = demo.map((d) => d.id);
  const placeholders = ids.map(() => '?').join(',');
  try {
    // Detach order history FIRST: orders keep immutable history, but
    // the service rows they reference are removed below (foreign keys
    // are enforced, so deleting referenced rows would otherwise crash
    // the boot). Detached orders render with a blank service name.
    db.prepare(
      `UPDATE orders SET provider_id=NULL, service_id=NULL
       WHERE provider_id IN (${placeholders})
          OR service_id IN (SELECT id FROM services WHERE provider_id IN (${placeholders}))`
    ).run(...ids, ...ids);
    db.prepare(`DELETE FROM services WHERE provider_id IN (${placeholders})`).run(...ids);
    db.prepare(`DELETE FROM providers WHERE adapter='demo'`).run();
  } catch (e) {
    console.warn('[instasmm] Legacy demo-provider cleanup could not complete — resolve manually:', e.message);
  }
}

// Rebuild the orders table with a NULLABLE service_id (history rows must
// survive service deletion). No-op on databases that already allow NULL.
function ensureServiceIdNullable() {
  if (db.isPg) {
    // schema.pg.sql declares service_id nullable, so a database
    // created by this schema needs nothing. A database from an
    // older PostgreSQL schema gets the same one-time relaxation
    // (a plain ALTER — no table rebuild is needed in PostgreSQL).
    const row = db.prepare(
      `SELECT is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'service_id'`
    ).get();
    if (!row) return;
    if (String(row.is_nullable).toUpperCase() === 'YES') return;
    console.log('[instasmm] Migrating orders.service_id to nullable (history preservation)…');
    db.exec('ALTER TABLE orders ALTER COLUMN service_id DROP NOT NULL');
    return;
  }
  const cols = db.prepare('PRAGMA table_info(orders)').all();
  const svc = cols.find((c) => c.name === 'service_id');
  if (!svc || !svc.notnull) return; // already nullable — nothing to do
  console.log('[instasmm] Migrating orders.service_id to nullable (history preservation)…');
  const colList = cols.map((c) => c.name);
  db.exec('PRAGMA defer_foreign_keys = ON');
  db.exec('BEGIN');
  try {
    const ddl = `CREATE TABLE orders_new (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      order_ref        TEXT UNIQUE NOT NULL,
      user_id          INTEGER NOT NULL REFERENCES users(id),
      service_id       INTEGER REFERENCES services(id),
      provider_id      INTEGER REFERENCES providers(id),
      provider_order_id TEXT,
      link             TEXT NOT NULL,
      quantity         INTEGER NOT NULL,
      price_inr        INTEGER NOT NULL,
      base_cost_inr    INTEGER NOT NULL,
      coupon_id        INTEGER REFERENCES coupons(id),
      discount_inr     INTEGER NOT NULL DEFAULT 0,
      status           TEXT NOT NULL DEFAULT 'PENDING',
      start_count      INTEGER NOT NULL DEFAULT 0,
      remains          INTEGER NOT NULL DEFAULT 0,
      provider_charge  REAL,
      provider_currency TEXT,
      provider_meta    TEXT,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    )`;
    db.exec(ddl);
    db.exec(`INSERT INTO orders_new (${colList.join(', ')})
             SELECT ${colList.join(', ')} FROM orders`);
    db.exec('DROP TABLE orders');
    db.exec('ALTER TABLE orders_new RENAME TO orders');
    db.exec('CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, created_at)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_orders_provider ON orders(provider_id, status)');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_prov_order ON orders(provider_id, provider_order_id) WHERE provider_order_id IS NOT NULL');
    db.exec('COMMIT');
    console.log('[instasmm] orders.service_id is now nullable.');
  } catch (e) {
    db.exec('ROLLBACK');
    console.warn('[instasmm] orders.service_id migration failed — demo cleanup aborted:', e.message);
  }
}

// ---------------------------------------------------------------------------
// Production account safety. Runs on every production boot:
//  1) Admin emails refused by config.js (placeholder/test credentials) lose
//     their session and are demoted + disabled. Their rows are kept as
//     evidence — nothing is deleted.
//  2) A demo account that still uses the published demo password is disabled.
// Both cases are written to security_logs.
// ---------------------------------------------------------------------------
function enforceAccountSafety() {
  if (process.env.NODE_ENV !== 'production') return;
  const note = (userId, email, action, detail) => {
    try {
      db.prepare('INSERT INTO security_logs (user_id, email, action, ip, detail, created_at) VALUES (?,?,?,?,?,?)')
        .run(userId || null, email || null, action, 'boot', detail, Date.now());
    } catch { /* audit failure must not stop the boot */ }
  };

  for (const email of config.disabledPlaceholderAdmins || []) {
    const u = db.prepare('SELECT id, email FROM users WHERE email=?').get(email);
    if (!u) continue;
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
    db.prepare("UPDATE users SET role='client', status='banned' WHERE id=?").run(u.id);
    note(u.id, u.email, 'admin_disabled_insecure_credentials',
      'Placeholder/test admin credentials were refused in production; account disabled.');
    console.warn(`[security] Admin account disabled (test credentials in production): ${u.email}`);
  }

  // 3) A row that claims admin but is not on the config list can never sign in
  //    (requireAdmin enforces that). Demote it in production so no phantom
  //    admin stays visible, and end its sessions. The row is kept as evidence.
  const strays = db.prepare("SELECT id, email FROM users WHERE role='admin'").all()
    .filter((u) => !Object.hasOwn(config.admins, String(u.email || '').toLowerCase()));
  for (const u of strays) {
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
    db.prepare("UPDATE users SET role='client' WHERE id=?").run(u.id);
    note(u.id, u.email, 'admin_removed_not_configured',
      'This account claimed the admin role but is not in the configured admin list; it was demoted.');
    console.warn(`[security] Admin role removed from an account that is not configured: ${u.email}`);
  }

  const demo = db.prepare("SELECT id, email, password_hash, status FROM users WHERE email='demo@instasmm.store'").get();
  if (demo && demo.status !== 'banned' && verifyPassword('demo123', demo.password_hash)) {
    db.prepare("UPDATE users SET status='banned' WHERE id=?").run(demo.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(demo.id);
    note(demo.id, demo.email, 'demo_account_disabled',
      'The demo account still used the published default password and was disabled.');
    console.warn('[security] Demo account demo@instasmm.store used the published password and was disabled.');
  }
}

// ---------------------------------------------------------------------------
// Seeding — runs only when the users table is empty (first boot).
// ---------------------------------------------------------------------------
function seedIfEmpty() {
  const { users } = count('SELECT COUNT(*) AS users FROM users');
  if (users > 0) return;

  console.log('[instasmm] First boot — seeding database…');
  const now = Date.now();

  // 1) Admin accounts — credentials live ONLY in config.js
  const insUser = db.prepare(
    `INSERT INTO users (email, password_hash, role, name, wallet_balance, total_spent_inr, status, no_profit, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`
  );
  for (const [email, password] of Object.entries(config.admins)) {
    insUser.run(email, hashPassword(password), 'admin', 'Admin', 0, 0, 'active', 0, now);
    console.log(`   admin seeded: ${email}`);
  }

  // 2) Settings (keys already ensured by ensureDefaults; keep any explicit rows)
  const insSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(config.defaultSettings)) insSetting.run(k, String(v));

  // 3) Demo client + coupons (account-level seed always runs)
  // The demo client is a REAL account in every environment, so it must
  // follow the same funding rule as any customer: it starts at ZERO.
  // Only the isolated test suite (SMM_TEST=1) funds it explicitly —
  // production must never ship free default wallet credit.
  // node:sqlite exposes lastInsertRowid on the RESULT of run(),
  // not on the statement object — reading it from the statement
  // yields undefined, and Number(undefined) = NaN binds as NULL
  // (NOT NULL constraint violation on notifications.user_id).
  const insDemo = db.prepare(
    `INSERT INTO users (email, password_hash, role, name, wallet_balance, total_spent_inr, status, no_profit, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`
  );
  // The demo login (a KNOWN password) is a TEST fixture only. A production
  // first boot must not create it: that would publish a working account.
  const seedDemo = process.env.SMM_TEST === '1' || process.env.NODE_ENV !== 'production';
  const demoBalance = process.env.SMM_TEST === '1' ? 50000 : 0;
  const demoId = seedDemo
    ? Number(insDemo.run('demo@instasmm.store', hashPassword('demo123'), 'client', 'Demo User', demoBalance, 0, 'active', 0, now).lastInsertRowid)
    : null;
  const insCoupon = db.prepare(
    `INSERT INTO coupons (code, type, value, min_order_inr, starts_at, expires_at, active, usage_limit, used_count, created_at)
     VALUES (?,?,?,?,?,?,1,?,0,?)`
  );
  insCoupon.run('WELCOME10', 'percent', 10, 0, now, now + 365 * 24 * 3600 * 1000, null, now);
  insCoupon.run('SAVE100', 'fixed_inr', 10000, 10000, now, now + 365 * 24 * 3600 * 1000, 500, now);

  // 4) Provider + catalog — ONLY in automated-test mode (SMM_TEST=1). A normal
  //    production boot seeds NO provider and NO services: the client surfaces
  //    "Provider not configured" until an admin adds a real provider.
  if (process.env.SMM_TEST === '1') {
    console.log('[instasmm] SMM_TEST=1 — seeding test provider (demo adapter) + catalog…');
    const prov = db.prepare(
      `INSERT INTO providers (name, adapter, api_url, api_key, active, balance, currency, markup_type, markup_value, created_at, updated_at)
       VALUES ('Test Provider (Simulated)', 'demo', NULL, NULL, 1, 100000, 'USD', 'percent', 0, ?, ?)`
    ).run(now, now).lastInsertRowid;

    const categories = [
      ['Instagram', 'instagram', 'camera'],
      ['YouTube', 'youtube', 'play'],
      ['Facebook', 'facebook', 'thumbsUp'],
      ['Twitter / X', 'twitter', 'birds'],
      ['Telegram', 'telegram', 'send'],
      ['TikTok', 'tiktok', 'music'],
    ];
    const insCat = db.prepare('INSERT INTO categories (name, slug, icon, sort, active) VALUES (?,?,?,?,1)');
    const catIdBySlug = {};
    for (const [i, c] of categories.entries()) {
      catIdBySlug[c[1]] = Number(insCat.run(c[0], c[1], c[2], i).lastInsertRowid);
    }

    // [catSlug, name, description, speed, min, max, ratePer1000, type, refill, cancel]
    const svcDef = [
      ['instagram', 'Instagram Followers', 'High-quality Instagram Followers.', '0-30 min', 50, 100000, 12, 'Default', 1, 1],
      ['instagram', 'Instagram Likes', 'Instant Instagram Likes for your post.', '0-15 min', 10, 50000, 7, 'Default', 1, 1],
      ['instagram', 'Instagram Views (Reel)', 'Smooth Reel views delivered gradually.', '10-60 min', 50, 500000, 6, 'Default', 1, 0],
      ['youtube', 'YouTube Subscribers', 'Genuine-looking YouTube Subscribers.', '1-3 hrs', 20, 100000, 45, 'Default', 0, 0],
      ['youtube', 'YouTube Views', 'Retention-friendly YouTube Views.', '0-30 min', 100, 2000000, 3.5, 'Default', 0, 0],
      ['youtube', 'YouTube Likes', 'Fast YouTube Likes on videos.', '0-20 min', 20, 100000, 25, 'Default', 0, 0],
      ['facebook', 'Facebook Followers', 'Facebook Page Followers.', '0-45 min', 20, 200000, 14, 'Default', 1, 0],
      ['twitter', 'Twitter / X Followers', 'Start count starts after 1-2 hours.', '1-2 hrs', 20, 200000, 18, 'Default', 1, 0],
      ['twitter', 'Twitter / X Retweets', 'Retweets on your tweet.', '0-30 min', 10, 50000, 40, 'Default', 0, 0],
      ['telegram', 'Telegram Members', 'Slow-drip Telegram group members.', '1-6 hrs', 25, 100000, 15, 'Default', 1, 0],
      ['telegram', 'Telegram Post Views', 'Instant Telegram channel post views.', '0-10 min', 50, 500000, 4, 'Default', 0, 0],
      ['tiktok', 'TikTok Followers', 'TikTok Followers with minimum drop rate.', '0-1 hrs', 50, 100000, 20, 'Default', 1, 0],
      ['tiktok', 'TikTok Video Likes', 'TikTok video likes.', '0-20 min', 10, 100000, 8, 'Default', 1, 0],
    ];
    const insSvc = db.prepare(
      `INSERT INTO services
         (category_id, provider_id, provider_service_id, name, description, speed_hint,
          min, max, provider_rate, admin_rate, type, refill, cancel, markup_type, markup_value, status, created_at,
          cost_inr, cost_checked_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'percent',35,1,?,?,?)`
    );
    const tSvc = new Map(svcDef.map((s) => [s[1], s]));
    for (const [catSlug, name, desc, speed, min, max, baseRate] of svcDef) {
      const adminRate = Number((baseRate * 1.35).toFixed(4)); // default 35% markup, not rounded to whole rupees
      const svc = tSvc.get(name);
      insSvc.run(
        catIdBySlug[catSlug], prov,
        `test-svc-${Math.random().toString(36).slice(2, 8)}`,
        name, desc, speed, min, max, baseRate, adminRate, svc ? svc[7] : 'Default',
        svc ? svc[8] : 1, svc ? svc[9] : 0, now,
        baseRate, now // trusted INR cost, freshly checked (seeded services are orderable)
      );
    }
  }

  // Welcome notification goes to the DEMO CLIENT's real row id — with
  // admin accounts seeded first, the demo client is no longer id 2.
  if (demoId !== null) {
    db.prepare(
      `INSERT INTO notifications (user_id, type, title, body, created_at)
       VALUES (?, 'admin', 'Welcome to InstaSMM', 'Your account is ready. Top up your wallet and place your first order!', ?)`
    ).run(demoId, now);
  }

  console.log('[instasmm] Seed complete.');
  if (process.env.SMM_TEST === '1') {
    // Credentials are printed ONLY in the isolated test environment —
    // never to production logs.
    console.log('[instasmm]   Demo client : demo@instasmm.store / demo123');
  } else if (seedDemo) {
    console.log('[instasmm]   Demo client : demo@instasmm.store (starts at ₹0.00 — no free credit)');
  } else {
    console.log('[instasmm]   Demo client: not created (production)');
  }
  console.log('[instasmm]   Admins      : see server/config.js');
  console.log('[instasmm]   Demo coupons: WELCOME10 (10%), SAVE100 (₹100 off)');
}

function count(sql) {
  return db.prepare(sql).get();
}

export function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  return row ? row.value : undefined;
}
export function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, String(value));
  return value;
}
export function getExchangeRate() {
  return Number(getSetting('exchange_rate') || config.defaultSettings.exchange_rate);
}

// Statement cache for hot call-sites.
export const stmt = {
  userByEmail: () => db.prepare('SELECT * FROM users WHERE email = ?'),
  userById: () => db.prepare('SELECT * FROM users WHERE id = ?'),
  serviceById: () => db.prepare('SELECT * FROM services WHERE id = ?'),
};
