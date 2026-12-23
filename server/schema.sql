-- ===========================================================================
-- InstaSMM — SQLite schema
-- Money is stored as INTEGER whole subunits to avoid float drift:
--   INR amount  => paise (₹1.00 = 100)
--   USD amount  => cents ($1.00 = 100)
-- Timestamps    => UNIX epoch milliseconds (UTC). IST only at display time.
-- ===========================================================================

PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  email          TEXT UNIQUE NOT NULL,
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL DEFAULT 'client',          -- 'admin' | 'client'
  name           TEXT,
  avatar         TEXT,                                    -- selected profile avatar id (null = initials)
  wallet_balance INTEGER NOT NULL DEFAULT 0,              -- INR in paise
  total_spent_inr INTEGER NOT NULL DEFAULT 0,             -- INR in paise
  status         TEXT NOT NULL DEFAULT 'active',          -- 'active' | 'banned'
  no_profit      INTEGER NOT NULL DEFAULT 0,              -- 1 = owner's favourite (0% markup)
  created_at     INTEGER NOT NULL,
  last_login_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ip         TEXT,
  user_agent TEXT,                       -- device/browser label for Admin -> Security
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS categories (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  name    TEXT NOT NULL,
  slug    TEXT UNIQUE NOT NULL,
  icon    TEXT,
  sort    INTEGER NOT NULL DEFAULT 0,
  active  INTEGER NOT NULL DEFAULT 1
);

-- Provider row. api_url / api_key are SERVER-SIDE ONLY and are never
-- serialized into any response.
CREATE TABLE IF NOT EXISTS providers (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  adapter      TEXT NOT NULL DEFAULT 'smmpost', -- 'smmpost' (production) | 'demo' (test-only)
  api_url      TEXT,
  api_key      TEXT,
  env_managed  INTEGER NOT NULL DEFAULT 0,  -- 1 = row is managed by the
                                             -- THEMAINSMMPROVIDER_* env vars
                                             -- (server/lib/managedProvider.js)
  active       INTEGER NOT NULL DEFAULT 1,
  balance      REAL,                            -- last known provider balance
  currency     TEXT NOT NULL DEFAULT 'USD',     -- provider billing currency
  markup_type  TEXT NOT NULL DEFAULT 'percent', -- 'percent' | 'fixed' (customer pricing)
  markup_value REAL NOT NULL DEFAULT 0,
  last_sync_at INTEGER,                         -- last successful service sync
  last_success_at INTEGER,                      -- last successful API call (test/status)
  last_error   TEXT,                            -- last API error message (never contains keys)
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS services (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  cost_inr           REAL,       -- supplier cost, INR per 1000 (see pricingPolicy)
  cost_checked_at    INTEGER,    -- last successful supplier refresh (ms); stale blocks ordering
  category_id        INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  provider_id        INTEGER NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  provider_service_id TEXT,
  name               TEXT NOT NULL,
  description        TEXT,
  speed_hint         TEXT,            -- "0-15 min" etc (admin/provider supplied)
  type               TEXT,            -- provider service type (Default/Comments/...)
  min                INTEGER NOT NULL DEFAULT 1,
  max                INTEGER NOT NULL DEFAULT 999999,
  provider_rate      REAL NOT NULL,   -- base cost per 1000 (server-side only
                                       -- for normal users; the selling price driver)
  admin_rate         REAL NOT NULL,   -- selling rate per 1000
  quality            TEXT,            -- provider quality tier, when supplied
  markup_type        TEXT NOT NULL DEFAULT 'percent',  -- 'percent' | 'fixed'
  markup_value       REAL NOT NULL DEFAULT 0,
  refill             INTEGER NOT NULL DEFAULT 0,      -- provider supports refill
  cancel             INTEGER NOT NULL DEFAULT 0,      -- provider supports cancel
  status             INTEGER NOT NULL DEFAULT 1,      -- 1 active, 0 disabled
  health_state       TEXT NOT NULL DEFAULT 'live',    -- live | paused | quarantined (see lib/serviceHealth.js)
  health_reason      TEXT,                            -- why the system paused or quarantined it
  health_changed_at  INTEGER,                         -- when the state last changed
  health_reset_at    INTEGER,                         -- failures before this time are not counted
  created_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_services_cat ON services(category_id);
CREATE INDEX IF NOT EXISTS idx_services_provider ON services(provider_id);
-- One row per (provider, upstream service) so sync upserts are idempotent.
CREATE UNIQUE INDEX IF NOT EXISTS idx_services_prov_svc ON services(provider_id, provider_service_id);

CREATE TABLE IF NOT EXISTS orders (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  order_ref        TEXT UNIQUE NOT NULL,   -- public "Order ID" shown to users
  user_id          INTEGER NOT NULL REFERENCES users(id),
  service_id       INTEGER REFERENCES services(id),   -- NULL when the service is deleted (history preserved)
  provider_id      INTEGER REFERENCES providers(id),  -- NULL after provider deletion (history preserved)
  provider_order_id TEXT,
  link             TEXT NOT NULL,
  quantity         INTEGER NOT NULL,
  price_inr        INTEGER NOT NULL,       -- sale price, paise
  base_cost_inr    INTEGER NOT NULL,       -- provider cost, paise (server-side only)
  coupon_id        INTEGER REFERENCES coupons(id),
  discount_inr     INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'PENDING',
  start_count      INTEGER NOT NULL DEFAULT 0,
  remains          INTEGER NOT NULL DEFAULT 0,
  provider_charge  REAL,                   -- provider-charged amount (status sync)
  provider_currency TEXT,                  -- provider billing currency for charge
  provider_fx_rate  REAL,                  -- INR per USD when provider_charge was recorded (NULL = not stored)
  provider_meta    TEXT,                   -- JSON extras from provider (supplier id, etc)
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_provider ON orders(provider_id, status);
-- Idempotency guard for placeOrder: a provider order id is accepted exactly once.
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_prov_order ON orders(provider_id, provider_order_id) WHERE provider_order_id IS NOT NULL;

-- Wallet ledger (single source of truth for balance changes)
CREATE TABLE IF NOT EXISTS transactions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id),
  type          TEXT NOT NULL,            -- deposit|order|refund|admin_credit|admin_debit
  amount_inr    INTEGER NOT NULL,         -- signed, paise
  balance_after INTEGER NOT NULL,
  ref_id        INTEGER,                  -- related order/deposit id
  meta_json     TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tx_user ON transactions(user_id, created_at);

CREATE TABLE IF NOT EXISTS deposits (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(id),
  invoice_id     TEXT,                    -- Apirone invoice id (or sim id)
  currency       TEXT NOT NULL,           -- LTC | BEP20_USDT | ERC20_USDT
  amount_usd     INTEGER NOT NULL,        -- cents
  amount_inr     INTEGER NOT NULL,        -- paise (credited amount)
  address        TEXT,
  status         TEXT NOT NULL DEFAULT 'pending', -- pending|in_progress|confirmed|failed|expired|rejected
  is_simulated   INTEGER NOT NULL DEFAULT 0,
  paid_usd       INTEGER NOT NULL DEFAULT 0,  -- cumulative USD cents credited
  received_minor REAL,                       -- cumulative crypto minor units verified received
  tx_hash        TEXT,                       -- last verified on-chain txid (real only, never fabricated)
  provider_event TEXT,                    -- last raw webhook event that touched it
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  paid_at        INTEGER,
  confirmed_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_deposits_user ON deposits(user_id, status);
CREATE INDEX IF NOT EXISTS idx_deposits_invoice ON deposits(invoice_id);

CREATE TABLE IF NOT EXISTS coupons (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  code          TEXT UNIQUE NOT NULL,
  type          TEXT NOT NULL,            -- 'percent' | 'fixed_inr'
  value         REAL NOT NULL,            -- percent (0-100) or INR paise for fixed
  min_order_inr INTEGER NOT NULL DEFAULT 0, -- min order subtotal (paise) to apply
  starts_at     INTEGER,
  expires_at    INTEGER,
  active        INTEGER NOT NULL DEFAULT 1,
  usage_limit   INTEGER,                  -- NULL = unlimited
  used_count    INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS coupon_uses (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  coupon_id      INTEGER NOT NULL REFERENCES coupons(id),
  user_id        INTEGER NOT NULL REFERENCES users(id),
  order_id       INTEGER,
  discount_inr   INTEGER NOT NULL,
  created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,           -- target user (or 0 = broadcast)
  type       TEXT NOT NULL,              -- deposit|order|admin|account|general
  title      TEXT NOT NULL,
  body       TEXT,
  read_at    INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read_at);

CREATE TABLE IF NOT EXISTS tickets (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  subject    TEXT NOT NULL,
  order_id   INTEGER,                    -- optional attached order
  priority   TEXT NOT NULL DEFAULT 'medium',
  status     TEXT NOT NULL DEFAULT 'open', -- open|pending|closed
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ticket_replies (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id   INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL,
  sender_role TEXT NOT NULL,             -- 'client' | 'admin'
  body        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS security_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER,
  email      TEXT,
  action     TEXT NOT NULL,              -- login|failed_login|logout|ban|unban|admin_credit|...
  ip         TEXT,
  detail     TEXT,                       -- optional audit context (reason, references)
  ua         TEXT,                       -- browser/device for admin sign-ins
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sec_logs ON security_logs(created_at);

-- Blocked network addresses for admin access (server/lib/ipGuard.js).
-- expires_at NULL = blocked until an admin removes it.
CREATE TABLE IF NOT EXISTS admin_ip_bans (
  ip         TEXT PRIMARY KEY,
  reason     TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Hourly database backups (see server/lib/dbBackup.js). Metadata only: the
-- archives themselves live in data/backups and are removed after delivery.
CREATE TABLE IF NOT EXISTS db_backups (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at         INTEGER NOT NULL,
  finished_at        INTEGER,
  trigger            TEXT NOT NULL,                              -- automatic | manual
  status             TEXT NOT NULL,                              -- running | created | delivered | failed | interrupted
  delivery_status    TEXT NOT NULL DEFAULT 'not_attempted',      -- not_attempted | uploading | delivered | failed
  file_name          TEXT,
  size_bytes         INTEGER,
  duration_ms        INTEGER,
  delivery_attempts  INTEGER NOT NULL DEFAULT 0,
  delivered_at       INTEGER,
  discord_message_id TEXT,
  error              TEXT
);
CREATE INDEX IF NOT EXISTS idx_db_backups_started ON db_backups(started_at);

-- Admin crypto withdrawal / sweep history. Real provider transfers only — the
-- transfer reference (or an explicit failure) is always recorded, and a tx hash
-- is NEVER fabricated. Idempotency: one key per submission attempt, and the
-- server refuses a fresh duplicate within a short window before API calls.
CREATE TABLE IF NOT EXISTS withdrawals (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id         INTEGER NOT NULL REFERENCES users(id),
  currency         TEXT NOT NULL,            -- LTC | TRC20_USDT | BEP20_USDT | ERC20_USDT
  currency_code    TEXT,                     -- ltc | usdt@trx | usdt@bnb | usdt@eth
  address          TEXT NOT NULL,
  mode             TEXT NOT NULL DEFAULT 'amount',  -- 'amount' | 'sweep'
  amount_minor     REAL NOT NULL,            -- crypto minor units sent
  amount_usd       INTEGER NOT NULL DEFAULT 0,      -- USD cents (value at send)
  rate_inr         INTEGER,                  -- INR exchange rate at send
  fee              TEXT NOT NULL DEFAULT 'normal',  -- 'normal' | 'priority' | 'custom' (Apirone transfer fee policy)
  subtract_fee     INTEGER NOT NULL DEFAULT 1,
  transfer_ref     TEXT,                     -- provider transfer/payment id (never a fake hash)
  tx_hash          TEXT,                     -- real on-chain transaction hash from the gateway (when reported)
  status           TEXT NOT NULL DEFAULT 'pending', -- pending|sent|failed
  error            TEXT,
  idempotency_key  TEXT UNIQUE,
  created_at       INTEGER NOT NULL,
  executed_at      INTEGER,
  confirmed_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_withdrawals_admin ON withdrawals(admin_id, created_at);

-- Owner-saved withdrawal addresses: one validated address per currency/network.
-- Set exclusively through the admin-only endpoints; the withdrawal flow always
-- reads from here and never asks for an address again (endpoint-only, so the
-- volume of an address is never presented to a client).
CREATE TABLE IF NOT EXISTS withdraw_addresses (
  currency   TEXT PRIMARY KEY,               -- LTC | TRC20_USDT | BEP20_USDT | ERC20_USDT
  address    TEXT NOT NULL,                  -- validated for that network
  network    TEXT NOT NULL,                  -- 'Litecoin' | 'TRC20' | 'BEP20' | 'ERC20'
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Manual INR (VCGetaway) deposit workflow. VCGetaway publishes no
-- merchant API documentation, so every INR payment is UNVERIFIED until
-- an authorized admin verifies the actual payment. The wallet is
-- credited the CREDIT amount (never the surcharge-inclusive total)
-- exactly once, atomically with the ledger entry. The crypto `deposits`
-- table is a separate flow and is untouched by this workflow.
CREATE TABLE IF NOT EXISTS inr_deposits (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         INTEGER NOT NULL REFERENCES users(id),
  credit_paise    INTEGER NOT NULL,     -- wallet credit the customer requested
  surcharge_paise INTEGER NOT NULL,     -- 10% customer surcharge
  total_paise     INTEGER NOT NULL,     -- what the customer must pay
  status          TEXT NOT NULL DEFAULT 'pending', -- pending|awaiting_verification|verified|denied
  invoice_ref     TEXT,                 -- gateway invoice reference (recorded when known)
  payment_ref     TEXT,                 -- UPI/transaction reference the admin verified
  verified_by     INTEGER REFERENCES users(id),
  verify_note     TEXT,
  created_at      INTEGER NOT NULL,
  verified_at     INTEGER,
  order_id        TEXT                  -- INSTA SMM GATEWAY order id (server-generated, unique)
);
CREATE INDEX IF NOT EXISTS idx_inr_deposits_user ON inr_deposits(user_id, status);
-- The UNIQUE index on order_id is created by the db.js migration (ensureColumns),
-- after the column is added. Creating it here would fail on existing databases.
-- Provider payment-event log (INR gate). A NEW table: created with IF NOT
-- EXISTS on every boot, no ALTER and no index on an existing table, so it is
-- safe on existing databases. Idempotency: a provider event can be recorded
-- once. Recording an event never credits a wallet; crediting remains with
-- the transactional verify path.
CREATE TABLE IF NOT EXISTS provider_payment_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  provider      TEXT NOT NULL,
  event_id      TEXT NOT NULL,
  deposit_id    INTEGER REFERENCES inr_deposits(id),
  order_id      TEXT,
  event_status  TEXT NOT NULL,
  amount_paise  INTEGER,
  currency      TEXT,
  source        TEXT NOT NULL,
  decision      TEXT NOT NULL,
  received_at   INTEGER NOT NULL,
  UNIQUE (provider, event_id)
);

-- Historical records only: never used by order submission, status polling or wallets.
CREATE TABLE IF NOT EXISTS recovered_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  service_name TEXT NOT NULL,
  service_id INTEGER REFERENCES services(id) ON DELETE SET NULL,
  provider_id INTEGER REFERENCES providers(id) ON DELETE SET NULL,
  provider_service_id TEXT,
  provider_order_id TEXT,
  original_order_id TEXT,
  link TEXT,
  quantity INTEGER,
  ordered_at INTEGER,
  status TEXT NOT NULL DEFAULT 'UNKNOWN',
  payment_method TEXT NOT NULL DEFAULT 'UNKNOWN',
  evidence TEXT NOT NULL,
  fingerprint TEXT NOT NULL UNIQUE,
  imported_by INTEGER NOT NULL REFERENCES users(id),
  imported_by_email TEXT NOT NULL,
  imported_at INTEGER NOT NULL,
  refill_state TEXT NOT NULL DEFAULT 'NONE',
  refill_requested_at INTEGER,
  refill_requested_by INTEGER,
  refill_reference TEXT
);
CREATE INDEX IF NOT EXISTS idx_recovered_user ON recovered_orders(user_id, imported_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_recovered_original ON recovered_orders(user_id, LOWER(original_order_id)) WHERE original_order_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_recovered_provider_order ON recovered_orders(provider_id, provider_order_id) WHERE provider_id IS NOT NULL AND provider_order_id IS NOT NULL;

-- Atomic payment-reference arbitration shared by manual review and YouPI.
-- Additive: existing deposits and balances are not changed.
CREATE TABLE IF NOT EXISTS inr_reference_claims (
  reference TEXT PRIMARY KEY,
  deposit_id BIGINT NOT NULL REFERENCES inr_deposits(id),
  created_at BIGINT NOT NULL
);

-- Durable refill claims; separate from delivery and wallet status.
CREATE TABLE IF NOT EXISTS order_refills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  requested_by INTEGER NOT NULL REFERENCES users(id),
  state TEXT NOT NULL CHECK(state IN ('REQUESTING','REQUESTED','UNKNOWN','REJECTED')),
  provider_reference TEXT,
  reason_code TEXT,
  requested_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_refills_open_order ON order_refills(order_id) WHERE state IN ('REQUESTING','REQUESTED','UNKNOWN');
CREATE INDEX IF NOT EXISTS idx_refills_history ON order_refills(order_id,requested_at);

-- Discord logging (lib/discordLogs.js). Additive: nothing existing is changed.
-- Outbox: every Discord log event is written here first, then sent by a worker.
-- The idempotency key is unique, so one business event yields at most one row.
CREATE TABLE IF NOT EXISTS discord_outbox (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  idem_key           TEXT NOT NULL UNIQUE,
  kind               TEXT NOT NULL,             -- order | auth | profit
  event              TEXT NOT NULL,
  payload_json       TEXT NOT NULL,             -- the finished Discord embed (whitelisted fields only)
  status             TEXT NOT NULL DEFAULT 'pending',  -- pending | sending | delivered | failed | skipped
  attempts           INTEGER NOT NULL DEFAULT 0,
  next_attempt_at    INTEGER NOT NULL,
  lease_until        INTEGER,
  lease_owner        TEXT,
  discord_message_id TEXT,
  last_error         TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  delivered_at       INTEGER,
  channel_id         TEXT,                     -- channel used when the event was queued
  order_id           TEXT,                     -- related order reference, when applicable
  user_id            INTEGER                    -- related customer, when applicable
);
CREATE INDEX IF NOT EXISTS idx_discord_outbox_due ON discord_outbox(status, next_attempt_at);

-- Discord connection and configuration activity (bot tests, guild checks, channel
-- checks, admin changes, manual retries). Never holds a token or an auth header.
CREATE TABLE IF NOT EXISTS discord_activity (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  event      TEXT NOT NULL,
  action     TEXT NOT NULL,
  status     TEXT NOT NULL,          -- ok | failed | info
  guild_id   TEXT,
  channel_id TEXT,
  actor      TEXT,
  detail     TEXT,
  error      TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_discord_activity_created ON discord_activity(created_at);

-- Discord interaction log: one row per inbound interaction id. The unique id makes a
-- repeated delivery (Discord retry, double click) replay the first response, never act twice.
CREATE TABLE IF NOT EXISTS discord_interaction_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  interaction_id TEXT NOT NULL UNIQUE,
  type           INTEGER NOT NULL,
  custom_id      TEXT,
  actor          TEXT,
  outcome        TEXT NOT NULL,          -- handled | duplicate | error | rejected
  latency_ms     INTEGER,
  response_json  TEXT,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_discord_ilog_created ON discord_interaction_log(created_at);

-- USDT on Polygon, paid to a fixed address and proven afterwards by a transaction hash or
-- a Cwallet receipt. proof_ref is UNIQUE so one payment can be claimed only once.
CREATE TABLE IF NOT EXISTS polygon_deposits (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id),
  proof_kind    TEXT NOT NULL,            -- hash | receipt
  proof_ref     TEXT NOT NULL UNIQUE,     -- lowercase tx hash, or the Cwallet transaction id
  proof_input   TEXT,                     -- what the customer pasted (trimmed)
  status        TEXT NOT NULL,            -- credited | review | rejected
  usdt_micro    INTEGER,                  -- verified amount, 1e-6 USDT
  from_addr     TEXT,
  paid_at       INTEGER,                  -- when the transfer happened (ms)
  credit_inr    INTEGER,                  -- paise credited
  reason        TEXT,
  created_at    INTEGER NOT NULL,
  decided_by    INTEGER,
  decided_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_polygon_dep_user ON polygon_deposits(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_polygon_dep_status ON polygon_deposits(status, created_at);

-- Realized financials for an order at the moment it closes. One row per (order, status),
-- so a closure is calculated and stored exactly once.
CREATE TABLE IF NOT EXISTS order_financial_snapshots (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id          INTEGER NOT NULL REFERENCES orders(id),
  order_ref         TEXT NOT NULL,
  status            TEXT NOT NULL,
  revenue_inr       INTEGER,                    -- customer debit, paise (NULL if no ledger row)
  refunds_inr       INTEGER NOT NULL DEFAULT 0, -- refunds recorded for this order, paise
  realized_inr      INTEGER,                    -- revenue minus refunds, paise
  cost_status       TEXT NOT NULL,              -- verified | missing | demo_unverified | unsupported_currency | no_ledger
  cost_inr          INTEGER,                    -- actual provider cost, paise (verified only)
  provider_charge   REAL,
  provider_currency TEXT,
  fx_rate           REAL,                       -- INR per 1 USD used at closure (USD charges only)
  fx_source         TEXT,                       -- stored_at_charge | closure_rate_fallback | NULL
  profit_inr        INTEGER,
  margin_pct        REAL,
  closed_at         INTEGER NOT NULL,
  UNIQUE (order_id, status)
);

-- Supplier partial/refund candidates. Money moves only when an admin approves one.
CREATE TABLE IF NOT EXISTS refund_candidates (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id               INTEGER NOT NULL UNIQUE REFERENCES orders(id),
  user_id                INTEGER NOT NULL REFERENCES users(id),
  provider_id            INTEGER REFERENCES providers(id),
  status                 TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  remains                INTEGER NOT NULL DEFAULT 0,
  quantity               INTEGER NOT NULL DEFAULT 0,
  user_paid_paise        INTEGER NOT NULL DEFAULT 0,
  supplier_base          REAL,                       -- supplier charge for the whole order (provider currency)
  supplier_refund        REAL,                       -- supplier refund for the undelivered part (provider currency)
  supplier_refund_source TEXT NOT NULL DEFAULT 'status',  -- status | transaction
  suggested_paise        INTEGER NOT NULL DEFAULT 0,
  credited_paise         INTEGER NOT NULL DEFAULT 0,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  decided_at             INTEGER,
  decided_by             INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_refund_candidates_status ON refund_candidates(status, id);

-- Automatic service health: one row per automatic pause, quarantine or restore.
CREATE TABLE IF NOT EXISTS service_health_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  order_id   INTEGER REFERENCES orders(id),
  kind       TEXT NOT NULL,          -- paused | quarantined | restore
  detail     TEXT,
  actor      TEXT,                   -- 'system' or the admin's email
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_service_health_events_svc ON service_health_events(service_id, id);

-- Rows imported from the supplier's transaction list (admin paste / CSV).
CREATE TABLE IF NOT EXISTS supplier_transactions (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id       INTEGER NOT NULL REFERENCES providers(id),
  external_id       TEXT NOT NULL,
  type              TEXT NOT NULL,
  amount            REAL NOT NULL,
  occurred_at       TEXT,
  supplier_order_id TEXT,
  details           TEXT,
  imported_at       INTEGER NOT NULL,
  UNIQUE(provider_id, external_id)
);

-- Append-only record of every price decision (sync, admin edit, bulk apply, blocks).
CREATE TABLE IF NOT EXISTS pricing_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at   INTEGER NOT NULL,
  kind         TEXT NOT NULL,
  service_id   INTEGER,
  provider_id  INTEGER,
  actor        TEXT,
  old_cost_inr REAL,
  new_cost_inr REAL,
  old_sell_inr REAL,
  new_sell_inr REAL,
  detail       TEXT
);
CREATE INDEX IF NOT EXISTS idx_pricing_events_created ON pricing_events(created_at);

-- Verified purchase conversions (Google Ads). One row per order: the UNIQUE
-- order_id and transaction_id guarantees a purchase is sent at most once.
CREATE TABLE IF NOT EXISTS purchase_conversions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id       INTEGER NOT NULL UNIQUE REFERENCES orders(id),
  order_ref      TEXT NOT NULL,
  user_id        INTEGER NOT NULL REFERENCES users(id),
  transaction_id TEXT NOT NULL UNIQUE,
  value          TEXT NOT NULL,            -- decimal string in the chosen currency
  currency       TEXT NOT NULL,            -- INR | USD | EUR
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_purchase_conversions_user ON purchase_conversions(user_id, created_at);

-- Orders the supplier could not fund yet. The customer's order stays Pending;
-- a worker resubmits each one once the supplier balance is topped up.
CREATE TABLE IF NOT EXISTS supplier_queue (
  order_id            INTEGER PRIMARY KEY REFERENCES orders(id),
  provider_id         INTEGER NOT NULL REFERENCES providers(id),
  provider_service_id TEXT NOT NULL,
  link                TEXT NOT NULL,
  quantity            INTEGER NOT NULL,
  extras_json         TEXT,
  status              TEXT NOT NULL,          -- waiting | submitting | done | failed | held | cancelled
  attempts            INTEGER NOT NULL DEFAULT 0,
  next_attempt_at     INTEGER NOT NULL,
  last_error          TEXT,                   -- admin-only category, never supplier text
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_supplier_queue_due ON supplier_queue(status, next_attempt_at);

-- Creator Studio: one public connection per user and platform. No password or
-- provider token is stored here; a handle plus a cached public snapshot only.
CREATE TABLE IF NOT EXISTS social_accounts (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(id),
  platform       TEXT NOT NULL,
  handle         TEXT NOT NULL,
  profile_url    TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'connecting',
  snapshot_json  TEXT,
  content_json   TEXT,
  last_synced_at INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE(user_id, platform)
);
CREATE INDEX IF NOT EXISTS idx_social_accounts_user ON social_accounts(user_id);


CREATE TABLE IF NOT EXISTS order_idempotency (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  idem_key   TEXT NOT NULL,
  order_id   INTEGER REFERENCES orders(id),  -- NULL while the order is being placed
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, idem_key)
);
CREATE INDEX IF NOT EXISTS idx_order_idem_created ON order_idempotency(created_at);

-- Verified supplier snapshots for live order tracking. One row per observed
-- CHANGE (plus a baseline), never one per poll. Unreported numbers are NULL.
CREATE TABLE IF NOT EXISTS order_tracking_snapshots (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id      INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status        TEXT NOT NULL,
  start_count   INTEGER,
  remains       INTEGER,
  current_count INTEGER,
  delivered     INTEGER,
  observed_at   INTEGER NOT NULL,
  source        TEXT NOT NULL DEFAULT 'supplier'
);
CREATE INDEX IF NOT EXISTS idx_tracking_snap_order ON order_tracking_snapshots(order_id, observed_at);
