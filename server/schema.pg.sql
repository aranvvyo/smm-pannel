-- ===========================================================================
-- InstaSMM — PostgreSQL schema (used when DATABASE_URL is set)
--
-- A faithful port of server/schema.sql. Differences are PostgreSQL-only:
--   • `INTEGER PRIMARY KEY AUTOINCREMENT`
--       → `BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY`
--     (SQLite's INTEGER is 64-bit; PostgreSQL's INTEGER is 32-bit and
--     epoch-millisecond timestamps and INR-paise money values exceed
--     that range, so EVERY integer column is BIGINT here)
--   • `REAL` → `DOUBLE PRECISION` (same 8-byte IEEE semantics)
--   • no PRAGMAs (foreign keys are always enforced in PostgreSQL)
--
-- Money is stored as INTEGER whole subunits to avoid float drift:
--   INR amount  => paise (₹1.00 = 100)
--   USD amount  => cents ($1.00 = 100)
-- Timestamps    => UNIX epoch milliseconds (UTC). IST only at display time.
--
-- This schema creates a FRESH application database. Existing SQLite
-- data is intentionally NOT migrated — the operator initializes the
-- new database deliberately (admins and providers are re-entered).
-- ===========================================================================

CREATE TABLE IF NOT EXISTS users (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email          TEXT UNIQUE NOT NULL,
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL DEFAULT 'client',          -- 'admin' | 'client'
  name           TEXT,
  avatar         TEXT,                                    -- selected profile avatar id (null = initials)
  wallet_balance BIGINT NOT NULL DEFAULT 0,               -- INR in paise
  total_spent_inr BIGINT NOT NULL DEFAULT 0,              -- INR in paise
  status         TEXT NOT NULL DEFAULT 'active',           -- 'active' | 'banned'
  no_profit      BIGINT NOT NULL DEFAULT 0,               -- 1 = owner's favourite (0% markup)
  created_at     BIGINT NOT NULL,
  last_login_at  BIGINT
);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ip         TEXT,
  user_agent TEXT,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS categories (
  id      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name    TEXT NOT NULL,
  slug    TEXT UNIQUE NOT NULL,
  icon    TEXT,
  sort    BIGINT NOT NULL DEFAULT 0,
  active  BIGINT NOT NULL DEFAULT 1
);

-- Provider row. api_url / api_key are SERVER-SIDE ONLY and are never
-- serialized into any response.
CREATE TABLE IF NOT EXISTS providers (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name         TEXT NOT NULL,
  adapter      TEXT NOT NULL DEFAULT 'smmpost', -- 'smmpost' (production) | 'demo' (test-only)
  api_url      TEXT,
  api_key      TEXT,
  env_managed  BIGINT NOT NULL DEFAULT 0,  -- 1 = row is managed by the
                                             -- THEMAINSMMPROVIDER_* env vars
                                             -- (server/lib/managedProvider.js)
  active       BIGINT NOT NULL DEFAULT 1,
  balance      DOUBLE PRECISION,                    -- last known provider balance
  currency     TEXT NOT NULL DEFAULT 'USD',          -- provider billing currency
  markup_type  TEXT NOT NULL DEFAULT 'percent',      -- 'percent' | 'fixed' (customer pricing)
  markup_value DOUBLE PRECISION NOT NULL DEFAULT 0,
  last_sync_at BIGINT,                               -- last successful service sync
  last_success_at BIGINT,                            -- last successful API call (test/status)
  last_error   TEXT,                                 -- last API error message (never contains keys)
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS services (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cost_inr           DOUBLE PRECISION,
  cost_checked_at    BIGINT,
  category_id        BIGINT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  provider_id        BIGINT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  provider_service_id TEXT,
  name               TEXT NOT NULL,
  description        TEXT,
  speed_hint         TEXT,            -- "0-15 min" etc (admin/provider supplied)
  type               TEXT,            -- provider service type (Default/Comments/...)
  min                BIGINT NOT NULL DEFAULT 1,
  max                BIGINT NOT NULL DEFAULT 999999,
  provider_rate      DOUBLE PRECISION NOT NULL,   -- base cost per 1000 (server-side only
                                                        -- for normal users; the selling price driver)
  admin_rate         DOUBLE PRECISION NOT NULL,   -- selling rate per 1000
  quality            TEXT,            -- provider quality tier, when supplied
  markup_type        TEXT NOT NULL DEFAULT 'percent',  -- 'percent' | 'fixed'
  markup_value       DOUBLE PRECISION NOT NULL DEFAULT 0,
  refill             BIGINT NOT NULL DEFAULT 0,      -- provider supports refill
  cancel             BIGINT NOT NULL DEFAULT 0,      -- provider supports cancel
  status             BIGINT NOT NULL DEFAULT 1,      -- 1 active, 0 disabled
  health_state       TEXT NOT NULL DEFAULT 'live',    -- live | paused | quarantined (see lib/serviceHealth.js)
  health_reason      TEXT,                            -- why the system paused or quarantined it
  health_changed_at  BIGINT,                          -- when the state last changed
  health_reset_at    BIGINT,                          -- failures before this time are not counted
  created_at         BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_services_cat ON services(category_id);
CREATE INDEX IF NOT EXISTS idx_services_provider ON services(provider_id);
-- One row per (provider, upstream service) so sync upserts are idempotent.
CREATE UNIQUE INDEX IF NOT EXISTS idx_services_prov_svc ON services(provider_id, provider_service_id);

CREATE TABLE IF NOT EXISTS coupons (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code          TEXT UNIQUE NOT NULL,
  type          TEXT NOT NULL,            -- 'percent' | 'fixed_inr'
  value         DOUBLE PRECISION NOT NULL, -- percent (0-100) or INR paise for fixed
  min_order_inr BIGINT NOT NULL DEFAULT 0, -- min order subtotal (paise) to apply
  starts_at     BIGINT,
  expires_at    BIGINT,
  active        BIGINT NOT NULL DEFAULT 1,
  usage_limit   BIGINT,                  -- NULL = unlimited
  used_count    BIGINT NOT NULL DEFAULT 0,
  created_at    BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_ref        TEXT UNIQUE NOT NULL,   -- public "Order ID" shown to users
  user_id          BIGINT NOT NULL REFERENCES users(id),
  service_id       BIGINT REFERENCES services(id),   -- NULL when the service is deleted (history preserved)
  provider_id      BIGINT REFERENCES providers(id),  -- NULL after provider deletion (history preserved)
  provider_order_id TEXT,
  link             TEXT NOT NULL,
  quantity         BIGINT NOT NULL,
  price_inr        BIGINT NOT NULL,       -- sale price, paise
  base_cost_inr    BIGINT NOT NULL,       -- provider cost, paise (server-side only)
  coupon_id        BIGINT REFERENCES coupons(id),
  discount_inr     BIGINT NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'PENDING',
  start_count      BIGINT NOT NULL DEFAULT 0,
  remains          BIGINT NOT NULL DEFAULT 0,
  provider_charge  DOUBLE PRECISION,       -- provider-charged amount (status sync)
  provider_currency TEXT,                   -- provider billing currency for charge
  provider_fx_rate  DOUBLE PRECISION,       -- INR per USD when provider_charge was recorded (NULL = not stored)
  provider_meta    TEXT,                   -- JSON extras from provider (supplier id, etc)
  created_at       BIGINT NOT NULL,
  updated_at       BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_provider ON orders(provider_id, status);

-- Automatic service health: one row per automatic pause, quarantine or restore.
-- Declared after orders, which it references; PostgreSQL needs the target table
-- to exist first on a fresh database.
CREATE TABLE IF NOT EXISTS service_health_events (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  service_id BIGINT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  order_id   BIGINT REFERENCES orders(id),
  kind       TEXT NOT NULL,          -- paused | quarantined | restore
  detail     TEXT,
  actor      TEXT,                   -- 'system' or the admin's email
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_service_health_events_svc ON service_health_events(service_id, id);

-- Idempotency guard for placeOrder: a provider order id is accepted exactly once.
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_prov_order ON orders(provider_id, provider_order_id) WHERE provider_order_id IS NOT NULL;

-- Wallet ledger (single source of truth for balance changes)
CREATE TABLE IF NOT EXISTS transactions (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id       BIGINT NOT NULL REFERENCES users(id),
  type          TEXT NOT NULL,            -- deposit|order|refund|admin_credit|admin_debit
  amount_inr    BIGINT NOT NULL,          -- signed, paise
  balance_after BIGINT NOT NULL,
  ref_id        BIGINT,                   -- related order/deposit id
  meta_json     TEXT,
  created_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tx_user ON transactions(user_id, created_at);

CREATE TABLE IF NOT EXISTS deposits (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id        BIGINT NOT NULL REFERENCES users(id),
  invoice_id     TEXT,                    -- Apirone invoice id (or sim id)
  currency       TEXT NOT NULL,           -- LTC | BEP20_USDT | ERC20_USDT
  amount_usd     BIGINT NOT NULL,         -- cents
  amount_inr     BIGINT NOT NULL,         -- paise (credited amount)
  address        TEXT,
  status         TEXT NOT NULL DEFAULT 'pending', -- pending|in_progress|confirmed|failed|expired|rejected
  is_simulated   BIGINT NOT NULL DEFAULT 0,
  paid_usd       BIGINT NOT NULL DEFAULT 0,  -- cumulative USD cents credited
  received_minor DOUBLE PRECISION,          -- cumulative crypto minor units verified received
  tx_hash        TEXT,                       -- last verified on-chain txid (real only, never fabricated)
  provider_event TEXT,                    -- last raw webhook event that touched it
  created_at     BIGINT NOT NULL,
  expires_at     BIGINT NOT NULL,
  paid_at        BIGINT,
  confirmed_at   BIGINT,
  -- Apirone real-payment support: minor units for crypto amounts,
  -- currency code as Apirone knows it, cumulative USD cents credited
  -- so far, plus verified-receipt fields.
  amount_minor   DOUBLE PRECISION,
  currency_code  TEXT,
  reject_reason  TEXT
);
CREATE INDEX IF NOT EXISTS idx_deposits_user ON deposits(user_id, status);
CREATE INDEX IF NOT EXISTS idx_deposits_invoice ON deposits(invoice_id);



CREATE TABLE IF NOT EXISTS coupon_uses (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  coupon_id      BIGINT NOT NULL REFERENCES coupons(id),
  user_id        BIGINT NOT NULL REFERENCES users(id),
  order_id       BIGINT,
  discount_inr   BIGINT NOT NULL,
  created_at     BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    BIGINT NOT NULL,           -- target user (or 0 = broadcast)
  type       TEXT NOT NULL,              -- deposit|order|admin|account|general
  title      TEXT NOT NULL,
  body       TEXT,
  read_at    BIGINT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read_at);

CREATE TABLE IF NOT EXISTS tickets (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id),
  subject    TEXT NOT NULL,
  order_id   BIGINT,                    -- optional attached order
  priority   TEXT NOT NULL DEFAULT 'medium',
  status     TEXT NOT NULL DEFAULT 'open', -- open|pending|closed
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS ticket_replies (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket_id   BIGINT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  user_id     BIGINT NOT NULL,
  sender_role TEXT NOT NULL,             -- 'client' | 'admin'
  body        TEXT NOT NULL,
  created_at  BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS security_logs (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    BIGINT,
  email      TEXT,
  action     TEXT NOT NULL,              -- login|failed_login|logout|ban|unban|admin_credit|...
  ip         TEXT,
  detail     TEXT,                       -- optional audit context (reason, references)
  ua         TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sec_logs ON security_logs(created_at);

-- Blocked network addresses for admin access (server/lib/ipGuard.js).
-- expires_at NULL = blocked until an admin removes it.
CREATE TABLE IF NOT EXISTS admin_ip_bans (
  ip         TEXT PRIMARY KEY,
  reason     TEXT,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Hourly database backups (see server/lib/dbBackup.js). Metadata only.
CREATE TABLE IF NOT EXISTS db_backups (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  started_at         BIGINT NOT NULL,
  finished_at        BIGINT,
  trigger            TEXT NOT NULL,
  status             TEXT NOT NULL,
  delivery_status    TEXT NOT NULL DEFAULT 'not_attempted',
  file_name          TEXT,
  size_bytes         BIGINT,
  duration_ms        BIGINT,
  delivery_attempts  BIGINT NOT NULL DEFAULT 0,
  delivered_at       BIGINT,
  discord_message_id TEXT,
  error              TEXT
);
CREATE INDEX IF NOT EXISTS idx_db_backups_started ON db_backups(started_at);

-- Admin crypto withdrawal / sweep history. Real provider transfers only — the
-- transfer reference (or an explicit failure) is always recorded, and a tx hash
-- is NEVER fabricated. Idempotency: one key per submission attempt, and the
-- server refuses a fresh duplicate within a short window before API calls.
CREATE TABLE IF NOT EXISTS withdrawals (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  admin_id         BIGINT NOT NULL REFERENCES users(id),
  currency         TEXT NOT NULL,            -- LTC | TRC20_USDT | BEP20_USDT | ERC20_USDT
  currency_code    TEXT,                     -- ltc | usdt@trx | usdt@bnb | usdt@eth
  address          TEXT NOT NULL,
  mode             TEXT NOT NULL DEFAULT 'amount',  -- 'amount' | 'sweep'
  amount_minor     DOUBLE PRECISION NOT NULL,    -- crypto minor units sent
  amount_usd       BIGINT NOT NULL DEFAULT 0,      -- USD cents (value at send)
  rate_inr         BIGINT,                  -- INR exchange rate at send
  fee              TEXT NOT NULL DEFAULT 'normal',  -- 'normal' | 'priority' | 'custom' (Apirone transfer fee policy)
  subtract_fee     BIGINT NOT NULL DEFAULT 1,
  transfer_ref     TEXT,                     -- provider transfer/payment id (never a fake hash)
  tx_hash          TEXT,                     -- real on-chain transaction hash from the gateway (when reported)
  status           TEXT NOT NULL DEFAULT 'pending', -- pending|sent|failed
  error            TEXT,
  idempotency_key  TEXT UNIQUE,
  created_at       BIGINT NOT NULL,
  executed_at      BIGINT,
  confirmed_at     BIGINT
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
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

-- Manual INR (VCGetaway) deposit workflow. VCGetaway publishes no
-- merchant API documentation, so every INR payment is UNVERIFIED until
-- an authorized admin verifies the actual payment. The wallet is
-- credited the CREDIT amount (never the surcharge-inclusive total)
-- exactly once, atomically with the ledger entry. The crypto `deposits`
-- table is a separate flow and is untouched by this workflow.
CREATE TABLE IF NOT EXISTS inr_deposits (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id         BIGINT NOT NULL REFERENCES users(id),
  credit_paise    BIGINT NOT NULL,     -- wallet credit the customer requested
  surcharge_paise BIGINT NOT NULL,     -- 10% customer surcharge
  total_paise     BIGINT NOT NULL,     -- what the customer must pay
  status          TEXT NOT NULL DEFAULT 'pending', -- pending|awaiting_verification|verified|denied
  invoice_ref     TEXT,                 -- gateway invoice reference (recorded when known)
  payment_ref     TEXT,                 -- UPI/transaction reference the admin verified
  verified_by     BIGINT REFERENCES users(id),
  verify_note     TEXT,
  created_at      BIGINT NOT NULL,
  verified_at     BIGINT,
  order_id        TEXT,                 -- INSTA SMM GATEWAY order id (server-generated, unique)
  expires_at      BIGINT,               -- invoice expiry (created_at + 24h); NULL on legacy rows
  upi_id          TEXT                  -- UPI ID shown on this invoice (fixed at creation)
);
CREATE INDEX IF NOT EXISTS idx_inr_deposits_user ON inr_deposits(user_id, status);
-- The UNIQUE index on order_id is NOT created here. On an existing database this
-- table already exists without order_id, so CREATE TABLE IF NOT EXISTS is a no-op
-- and an index here would abort startup. db.js ensureColumnsPg adds the column,
-- then creates idx_inr_deposits_order.

-- Historical records only: never used by order submission, status polling or wallets.
CREATE TABLE IF NOT EXISTS recovered_orders (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  service_name TEXT NOT NULL,
  service_id BIGINT REFERENCES services(id) ON DELETE SET NULL,
  provider_id BIGINT REFERENCES providers(id) ON DELETE SET NULL,
  provider_service_id TEXT,
  provider_order_id TEXT,
  original_order_id TEXT,
  link TEXT,
  quantity BIGINT,
  ordered_at BIGINT,
  status TEXT NOT NULL DEFAULT 'UNKNOWN',
  payment_method TEXT NOT NULL DEFAULT 'UNKNOWN',
  evidence TEXT NOT NULL,
  fingerprint TEXT NOT NULL UNIQUE,
  imported_by BIGINT NOT NULL REFERENCES users(id),
  imported_by_email TEXT NOT NULL,
  imported_at BIGINT NOT NULL,
  refill_state TEXT NOT NULL DEFAULT 'NONE',
  refill_requested_at BIGINT,
  refill_requested_by BIGINT,
  refill_reference TEXT
);
CREATE INDEX IF NOT EXISTS idx_recovered_user ON recovered_orders(user_id, imported_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_recovered_original ON recovered_orders(user_id, LOWER(original_order_id)) WHERE original_order_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_recovered_provider_order ON recovered_orders(provider_id, provider_order_id) WHERE provider_id IS NOT NULL AND provider_order_id IS NOT NULL;

-- Provider payment-event log (INR gate). A NEW table: IF NOT EXISTS, no ALTER,
-- no index on an existing table. Recording an event never credits a wallet.
CREATE TABLE IF NOT EXISTS provider_payment_events (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider      TEXT NOT NULL,
  event_id      TEXT NOT NULL,
  deposit_id    BIGINT REFERENCES inr_deposits(id),
  order_id      TEXT,
  event_status  TEXT NOT NULL,
  amount_paise  BIGINT,
  currency      TEXT,
  source        TEXT NOT NULL,
  decision      TEXT NOT NULL,
  received_at   BIGINT NOT NULL,
  UNIQUE (provider, event_id)
);


-- Atomic payment-reference arbitration shared by manual review and YouPI.
-- Additive: existing deposits and balances are not changed.
CREATE TABLE IF NOT EXISTS inr_reference_claims (
  reference TEXT PRIMARY KEY,
  deposit_id BIGINT NOT NULL REFERENCES inr_deposits(id),
  created_at BIGINT NOT NULL
);

-- Durable refill claims; separate from delivery and wallet status.
CREATE TABLE IF NOT EXISTS order_refills (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES orders(id),
  requested_by BIGINT NOT NULL REFERENCES users(id),
  state TEXT NOT NULL CHECK(state IN ('REQUESTING','REQUESTED','UNKNOWN','REJECTED')),
  provider_reference TEXT,
  reason_code TEXT,
  requested_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_refills_open_order ON order_refills(order_id) WHERE state IN ('REQUESTING','REQUESTED','UNKNOWN');
CREATE INDEX IF NOT EXISTS idx_refills_history ON order_refills(order_id,requested_at);

-- Discord logging (lib/discordLogs.js). Additive: nothing existing is changed.
-- Outbox: every Discord log event is written here first, then sent by a worker.
-- The idempotency key is unique, so one business event yields at most one row.
CREATE TABLE IF NOT EXISTS discord_outbox (
  id                 BIGSERIAL PRIMARY KEY,
  idem_key           TEXT NOT NULL UNIQUE,
  kind               TEXT NOT NULL,
  event              TEXT NOT NULL,
  payload_json       TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'pending',
  attempts           INTEGER NOT NULL DEFAULT 0,
  next_attempt_at    BIGINT NOT NULL,
  lease_until        BIGINT,
  lease_owner        TEXT,
  discord_message_id TEXT,
  last_error         TEXT,
  created_at         BIGINT NOT NULL,
  updated_at         BIGINT NOT NULL,
  delivered_at       BIGINT,
  channel_id         TEXT,
  order_id           TEXT,
  user_id            INTEGER
);
CREATE INDEX IF NOT EXISTS idx_discord_outbox_due ON discord_outbox(status, next_attempt_at);

CREATE TABLE IF NOT EXISTS discord_activity (
  id         BIGSERIAL PRIMARY KEY,
  event      TEXT NOT NULL,
  action     TEXT NOT NULL,
  status     TEXT NOT NULL,
  guild_id   TEXT,
  channel_id TEXT,
  actor      TEXT,
  detail     TEXT,
  error      TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_discord_activity_created ON discord_activity(created_at);

-- Discord interaction log: one row per inbound interaction id. The unique id makes a
-- repeated delivery (Discord retry, double click) replay the first response, never act twice.
CREATE TABLE IF NOT EXISTS discord_interaction_log (
  id             BIGSERIAL PRIMARY KEY,
  interaction_id TEXT NOT NULL UNIQUE,
  type           INTEGER NOT NULL,
  custom_id      TEXT,
  actor          TEXT,
  outcome        TEXT NOT NULL,          -- handled | duplicate | error | rejected
  latency_ms     INTEGER,
  response_json  TEXT,
  created_at     BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_discord_ilog_created ON discord_interaction_log(created_at);

-- USDT on Polygon, paid to a fixed address and proven afterwards by a transaction hash or
-- a Cwallet receipt. proof_ref is UNIQUE so one payment can be claimed only once.
CREATE TABLE IF NOT EXISTS polygon_deposits (
  id            BIGSERIAL PRIMARY KEY,
  user_id       BIGINT NOT NULL REFERENCES users(id),
  proof_kind    TEXT NOT NULL,            -- hash | receipt
  proof_ref     TEXT NOT NULL UNIQUE,     -- lowercase tx hash, or the Cwallet transaction id
  proof_input   TEXT,                     -- what the customer pasted (trimmed)
  status        TEXT NOT NULL,            -- credited | review | rejected
  usdt_micro    BIGINT,                  -- verified amount, 1e-6 USDT
  from_addr     TEXT,
  paid_at       BIGINT,                  -- when the transfer happened (ms)
  credit_inr    BIGINT,                  -- paise credited
  reason        TEXT,
  created_at    BIGINT NOT NULL,
  decided_by    BIGINT,
  decided_at    BIGINT
);
CREATE INDEX IF NOT EXISTS idx_polygon_dep_user ON polygon_deposits(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_polygon_dep_status ON polygon_deposits(status, created_at);

-- Realized financials for an order at closure. One row per (order, status).
CREATE TABLE IF NOT EXISTS order_financial_snapshots (
  id                BIGSERIAL PRIMARY KEY,
  order_id          BIGINT NOT NULL REFERENCES orders(id),
  order_ref         TEXT NOT NULL,
  status            TEXT NOT NULL,
  revenue_inr       BIGINT,
  refunds_inr       BIGINT NOT NULL DEFAULT 0,
  realized_inr      BIGINT,
  cost_status       TEXT NOT NULL,
  cost_inr          BIGINT,
  provider_charge   DOUBLE PRECISION,
  provider_currency TEXT,
  fx_rate           DOUBLE PRECISION,
  fx_source         TEXT,
  profit_inr        BIGINT,
  margin_pct        DOUBLE PRECISION,
  closed_at         BIGINT NOT NULL,
  UNIQUE (order_id, status)
);

-- Supplier partial/refund candidates. Money moves only when an admin approves one.
CREATE TABLE IF NOT EXISTS refund_candidates (
  id                     BIGSERIAL PRIMARY KEY,
  order_id               BIGINT NOT NULL UNIQUE REFERENCES orders(id),
  user_id                BIGINT NOT NULL REFERENCES users(id),
  provider_id            BIGINT REFERENCES providers(id),
  status                 TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  remains                INTEGER NOT NULL DEFAULT 0,
  quantity               INTEGER NOT NULL DEFAULT 0,
  user_paid_paise        BIGINT NOT NULL DEFAULT 0,
  supplier_base          DOUBLE PRECISION,
  supplier_refund        DOUBLE PRECISION,
  supplier_refund_source TEXT NOT NULL DEFAULT 'status',
  suggested_paise        BIGINT NOT NULL DEFAULT 0,
  credited_paise         BIGINT NOT NULL DEFAULT 0,
  created_at             BIGINT NOT NULL,
  updated_at             BIGINT NOT NULL,
  decided_at             BIGINT,
  decided_by             BIGINT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_refund_candidates_status ON refund_candidates(status, id);

-- Rows imported from the supplier's transaction list (admin paste / CSV).
CREATE TABLE IF NOT EXISTS supplier_transactions (
  id                BIGSERIAL PRIMARY KEY,
  provider_id       BIGINT NOT NULL REFERENCES providers(id),
  external_id       TEXT NOT NULL,
  type              TEXT NOT NULL,
  amount            DOUBLE PRECISION NOT NULL,
  occurred_at       TEXT,
  supplier_order_id TEXT,
  details           TEXT,
  imported_at       BIGINT NOT NULL,
  UNIQUE(provider_id, external_id)
);

-- Upgrades for databases created before the pricing floor (no-ops on new databases).
ALTER TABLE services ADD COLUMN IF NOT EXISTS cost_inr DOUBLE PRECISION;
ALTER TABLE services ADD COLUMN IF NOT EXISTS cost_checked_at BIGINT;

-- Append-only record of every price decision (sync, admin edit, bulk apply, blocks).
CREATE TABLE IF NOT EXISTS pricing_events (
  id           BIGSERIAL PRIMARY KEY,
  created_at   BIGINT NOT NULL,
  kind         TEXT NOT NULL,
  service_id   BIGINT,
  provider_id  BIGINT,
  actor        TEXT,
  old_cost_inr DOUBLE PRECISION,
  new_cost_inr DOUBLE PRECISION,
  old_sell_inr DOUBLE PRECISION,
  new_sell_inr DOUBLE PRECISION,
  detail       TEXT
);
CREATE INDEX IF NOT EXISTS idx_pricing_events_created ON pricing_events(created_at);

-- Orders the supplier could not fund yet. The customer's order stays Pending;
-- a worker resubmits each one once the supplier balance is topped up.
-- Verified purchase conversions (Google Ads). One row per order: the UNIQUE
-- order_id and transaction_id guarantees a purchase is sent at most once.
CREATE TABLE IF NOT EXISTS purchase_conversions (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id       BIGINT NOT NULL UNIQUE REFERENCES orders(id),
  order_ref      TEXT NOT NULL,
  user_id        BIGINT NOT NULL REFERENCES users(id),
  transaction_id TEXT NOT NULL UNIQUE,
  value          TEXT NOT NULL,
  currency       TEXT NOT NULL,
  created_at     BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_purchase_conversions_user ON purchase_conversions(user_id, created_at);

CREATE TABLE IF NOT EXISTS supplier_queue (
  order_id            BIGINT PRIMARY KEY REFERENCES orders(id),
  provider_id         BIGINT NOT NULL REFERENCES providers(id),
  provider_service_id TEXT NOT NULL,
  link                TEXT NOT NULL,
  quantity            INTEGER NOT NULL,
  extras_json         TEXT,
  status              TEXT NOT NULL,          -- waiting | submitting | done | failed | held | cancelled
  attempts            INTEGER NOT NULL DEFAULT 0,
  next_attempt_at     BIGINT NOT NULL,
  last_error          TEXT,                   -- admin-only category, never supplier text
  created_at          BIGINT NOT NULL,
  updated_at          BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_supplier_queue_due ON supplier_queue(status, next_attempt_at);

-- Creator Studio: public connections and cached profile snapshots.
CREATE TABLE IF NOT EXISTS social_accounts (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id        BIGINT NOT NULL REFERENCES users(id),
  platform       TEXT NOT NULL,
  handle         TEXT NOT NULL,
  profile_url    TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'connecting',
  snapshot_json  TEXT,
  content_json   TEXT,
  last_synced_at BIGINT NOT NULL DEFAULT 0,
  last_error     TEXT,
  created_at     BIGINT NOT NULL,
  updated_at     BIGINT NOT NULL,
  UNIQUE(user_id, platform)
);
CREATE INDEX IF NOT EXISTS idx_social_accounts_user ON social_accounts(user_id);


CREATE TABLE IF NOT EXISTS order_idempotency (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id),
  idem_key   TEXT NOT NULL,
  order_id   BIGINT REFERENCES orders(id),
  created_at BIGINT NOT NULL,
  UNIQUE(user_id, idem_key)
);
CREATE INDEX IF NOT EXISTS idx_order_idem_created ON order_idempotency(created_at);

-- Verified supplier snapshots for live order tracking. One row per observed
-- CHANGE (plus a baseline), never one per poll. Unreported numbers are NULL.
CREATE TABLE IF NOT EXISTS order_tracking_snapshots (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id      BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status        TEXT NOT NULL,
  start_count   BIGINT,
  remains       BIGINT,
  current_count BIGINT,
  delivered     BIGINT,
  observed_at   BIGINT NOT NULL,
  source        TEXT NOT NULL DEFAULT 'supplier'
);
CREATE INDEX IF NOT EXISTS idx_tracking_snap_order ON order_tracking_snapshots(order_id, observed_at);
