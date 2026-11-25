# Discord logging — Phase 2 audit report

Date: 2026-11-25. Scope: development workspace only. Nothing was deployed, pushed,
committed, or run against a production database, environment, or Discord server.

Status key: **PASS** (verified by a test that ran here), **FAIL** (defect found),
**BLOCKED** (required dependency or access missing), **NOT TESTED** (not run).

---

## 1. Summary of findings

| # | Finding | Severity | Status |
|---|---------|----------|--------|
| 1 | Disconnect was broken in the real app: `del(path, body)` dropped the body, so the server always refused the request | High | **Fixed**, verified by browser test that fails on the old code |
| 2 | Historical exchange rate was not stored; USD costs were converted at closure time | High (accuracy) | **Fixed**: rate stored when the supplier charge is recorded; fallback labelled |
| 3 | Over-refund (refunds > charge) was silently accepted | Medium | **Fixed**: flagged on the snapshot and embed; no balance changed |
| 4 | Discord 429 did not stop the batch; remaining rows kept hitting the limit | Medium | **Fixed**: tick stops on 429 |
| 5 | Admin test rate limit lived in process memory only | Medium | **Fixed**: stored in the shared settings table |
| 6 | Saved token that could not be decrypted (key changed) looked "saved" | Medium | **Fixed**: `token_usable` reported; nothing overwritten |
| 7 | Failed/skipped outbox rows never pruned | Low | **Fixed**: removed after 90 days |
| 8 | Partial orders get no refund for undelivered quantity | Business decision | **Not changed**: needs owner decision (section 4) |
| 9 | Crash after Discord accepts a message can cause one duplicate | Inherent | **Documented** (section 5); Discord has no dedupe key for bot messages |
| 10 | Stored key rotation has no versioned keyring | Design | **Documented**; procedure in section 2 |

---

## 2. Encryption and credential security — audit

| Check | Result | Evidence |
|-------|--------|----------|
| AES-256-GCM with auth tag | PASS | `server/lib/secretBox.js` (unchanged); `test-backup-secretbox` 13/13; Discord token round-trip test |
| Key length validated (≥32 chars) | PASS | `secretKeyConfigured()` used before every save/read; `saveBotToken` returns 503 when missing |
| No plaintext token stored | PASS | Test: stored value starts `enc:v1:`, does not contain the token |
| Token never in an API response | PASS (functions) / BLOCKED (HTTP) | Tests check the output of `saveBotToken`, `testBot` (success and failure), `checkChannel`, `sendTestLog`, `disconnectBot`, `readConfig`. The Express routes only spread these. HTTP-level check BLOCKED (express) |
| No token in logs or errors | PASS | Discord errors are built without the response body; test sends a 500 whose body echoes the token and checks the error text |
| Frontend never receives the token | PASS | Browser test: no token or `enc:v1:` text in the DOM; token input cleared after save |
| Missing key is safe | PASS | Save refused with 503; nothing stored. Worker defers, never sends |
| Key changed is safe | PASS (new) | `token_usable` is false; stored value not overwritten; worker does not send; re-save with new key restores service |
| Existing backup encryption unchanged | PASS | Backup suite 118/118; secretbox 13/13; backup token and Discord token coexist without leaking into each other's output |

**Key backup and rotation procedure (documented, not automated)**

1. **Back up the key** now, before any change: store `BACKUP_ENCRYPTION_KEY` in your
   password manager or secrets vault. Keep at least one offline copy. Never store it in
   the database, a backup archive, or a chat.
2. **Know the blast radius.** The same key protects the Discord token *and* the
   database-backup token. Changing the key makes **both** unreadable until each is
   re-entered. Backups already written are encrypted with their own key version; restore
   needs the key that was active when they were made.
3. **Rotation steps (planned change, not done):**
   1. Stop accepting admin changes to Discord and backup settings.
   2. Record the old key in the vault under a dated label.
   3. Set the new key in the server environment (owner action) and restart.
   4. In the admin dashboard, re-enter the Discord bot token, then run **Test bot
      connection**. Re-enter the backup token in the backup card and run a test.
   5. Keep the old key until at least one successful backup has been made under the new key.
4. **Safe failure:** if the key is wrong or missing, the system reports it and keeps the
   stored ciphertext. Nothing is reset or overwritten automatically.
5. **Not implemented:** a versioned keyring (`key_id` on each ciphertext) would allow
   rotation without re-entering tokens. It is a larger change that touches the backup
   format; it needs a separate, approved task.

---

## 3. Admin API security — audit

| Check | Result | Evidence |
|-------|--------|----------|
| Unauthenticated user cannot read settings | PASS (gate) / BLOCKED (HTTP) | `requireAdmin` returns 401 without a valid session (`test-discord-admin-auth`) |
| Customer cannot reach Discord admin endpoints | PASS (gate) / BLOCKED (HTTP) | Customer session → 403 |
| Admin role without config admin email is refused | PASS (gate) | DB role `admin` but email not in config → 403 |
| Banned or expired session refused | PASS | 401 in both cases |
| Gate applied before every route | PASS (source check) | `r.use(requireAdmin)` precedes all routes |
| Channel IDs validated | PASS | 17–20 digits; letters, short and long values refused |
| Test endpoints rate-limited | PASS | Now shared across instances via settings table; test: two handles on one DB file |
| Disconnect requires confirmation | PASS (server) / PASS (UI) | Server requires `confirm: 'DISCONNECT'`; UI button disabled until typed. The UI request was broken before (finding 1), now fixed |
| Invalid input handled | PASS (functions) / BLOCKED (HTTP) | Bad token → 400; bad channel → 400; unknown channel kind → 404 |
| No sensitive Discord response reaches the browser | PASS (functions) | Only `status`, `error` (our fixed wording), `channel_name`, `username` |
| Settings GET hides secrets | PASS (filter) / BLOCKED (HTTP) | `backup_*`, `discord_logs_*`, Apirone keys filtered. This closes the existing leak of `backup_token_enc` |
| Security events logged for admin actions | PASS | Real `logSecurity` listener test; actions write `discord_*` audit rows without secrets |

**Express route tests remain BLOCKED.** `express` is not installed and npm cannot reach
the registry from this sandbox. The gate, the listener, and every response builder are
tested. The HTTP wiring is not.

---

## 4. Accounting accuracy and partial-order audit

### 4.1 Methodology as implemented now

- **Revenue**: the customer's `transactions` debit for the order (`type = 'order'`).
- **Refunds**: `transactions` rows with `type = 'refund'` for the order.
- **Realized revenue** = revenue − refunds.
- **Cost**: the supplier's `provider_charge`. USD charges use the **stored rate** (see 4.2).
- **Profit** = realized revenue − cost. **Margin** = profit ÷ realized × 100, null when
  realized ≤ 0.

### 4.2 Historical exchange rate — fixed

- `orders.provider_fx_rate` (new, nullable) is written when a supplier charge is first
  recorded: at acceptance (`settleAccepted`) and when a status sync changes the charge.
- A repeat sync with an unchanged charge keeps the stored rate.
- Orders that already had a charge before this change have **no stored rate**. The system
  does **not** backfill one, because any value would be invented. For those orders, the
  closure rate is used and the snapshot and embed say so (`fx_source =
  closure_rate_fallback`, "FX warning").
- INR-billed suppliers need no rate.

Tests: stored rate used after the admin changes the rate; acceptance stores the rate in
force; status sync stores the rate once and repeat callbacks do not restamp; fallback
labelled; INR path unaffected. **PASS** (`test-discord-order-hooks`, `test-discord-phase2`).

### 4.3 Other accounting checks

| Check | Result | Evidence |
|-------|--------|----------|
| Full refund: realized 0, profit = −cost, margin null | PASS | `test-discord-phase2` |
| Partial refund (cancel with 40 of 100 remaining): refund 8000 of 20000, realized 12000 | PASS | `test-discord-order-hooks` (uses the real `cancelOrder`) |
| Repeated cancel creates exactly one refund row | PASS | `test-discord-order-hooks` |
| Over-refund flagged, not hidden | PASS | `test-discord-phase2` (mutant also caught) |
| Zero-value order: no divide-by-zero, no −0 | PASS | `test-discord-logs` (found and fixed `-0`) |
| Cancelled/failed never reported as completed profit | PASS | Title and "not final" text tested |
| Repeated completion callbacks: one snapshot, one profit report | PASS | `test-discord-logs`, `test-discord-order-hooks` |
| Customer balances and ledger rows unchanged by the Discord code | PASS | Discord code only reads the ledger and writes its own tables. Only the existing refund path writes refund rows |

### 4.4 Partial orders — findings (business decision required)

- Refund writers in the codebase are exactly two: `cancelOrder` (atomic claim, refunds
  once) and `rejectAndRefund` (before the supplier accepts). Both are unchanged.
- **PARTIAL orders get no refund.** When the supplier reports `PARTIAL` with undelivered
  quantity (`remains > 0`), no ledger refund is written. The customer keeps the full
  charge. The supplier's billed cost is what was actually charged, so the profit figure
  is based on real amounts, but customer revenue may include undelivered quantity.
- **Not changed.** Writing a refund here would move customer money, and the project has
  no approved rule for it. Your decision is needed on:
  1. Should undelivered quantity of a PARTIAL order be refunded automatically?
  2. If yes, at what rate (price × remains ÷ quantity, as the cancel path does)?
  3. Should it be triggered by sync, or only by an admin action?
- **Smallest safe change, if approved:** write one `refund` ledger row with `ref_id` = order
  id and an idempotency guard (unique on order id + refund kind, or a claim as in
  `cancelOrder`). The snapshot already sums `refund` rows, so no reporting change is needed.

### 4.5 Remaining accounting limits

- Provider charge changes after closure are not re-reported (snapshot is frozen).
- A cancel for a service with `cancel = 0` refunds nothing; revenue stays realized. This
  matches current behaviour and is not changed.

---

## 5. Outbox reliability — audit

| Scenario | Result | Evidence |
|----------|--------|----------|
| Two concurrent workers, one batch each, six events | PASS: each sent once | `test-discord-logs` (lease claim) |
| Lease held by another instance | PASS: not sent | Test |
| Expired lease recovered (worker crash before send) | PASS: sent once by the new worker | Test |
| Restart with pending events | PASS | Test (pending rows delivered by a new worker) |
| Discord 429 | PASS: retry at `retry-after`; tick stops | Tests (finding 4 fixed) |
| 5xx / network timeout | PASS: backoff 30 s, doubling, cap 1 h | Tests |
| Invalid token (401) | PASS: permanent; bot marked invalid | Test |
| Missing channel permission (403) / channel not found (404) | PASS: permanent; channel status updated | Tests |
| Maximum attempts (8) | PASS: gives up with a clear error | Test |
| Duplicate event prevention (idempotency key) | PASS | Repeated order/closure/auth events produce one row |
| Bot disconnected | PASS: events wait; disconnect skips pending | Test |
| Channel disabled after queueing | PASS: skipped, never sent | Test |
| Crash after Discord accepts the message | **Known limit**: resent once after lease expiry | Test documents this behaviour |

**Batch size.** The code default was **10**, not 3. The earlier tests passed `batch: 3`
explicitly. Decision: keep **10**. Reasons: one tick sends at most 10 messages, the loop
now stops on the first 429, and the worker runs every 15 s, so throughput is about 40
messages per minute per instance. Raising it would not help, and lowering it would only
slow delivery. Test: default batch 10 (PASS).

**Duplicate-message analysis.** Discord has no idempotency key for bot messages. The
system therefore guarantees at-least-once delivery, not exactly-once. A duplicate can only
occur if a worker crashes between Discord's acceptance and the local "delivered" write,
and the lease then expires. The lease (60 s) is longer than the send timeout (15 s), so a
slow but live send is not re-claimed. Under normal retry and concurrency conditions, one
logical event produces one message (PASS).

**Auth event flood.** Each failed login writes an outbox row. There is no throttle on
auth notifications. A brute-force attempt would fill the channel and hit Discord rate
limits. Mitigation today is the existing login throttle (5 attempts per 15 min per key),
which limits events but does not batch them. **Recommendation:** a per-IP summary embed
after N failures. Not implemented; needs a decision.

---

## 6. Backup integration compatibility — audit

| Check | Result | Evidence |
|-------|--------|----------|
| Backup Discord token and logging token are separate settings | PASS | Different keys (`backup_token_enc` vs `discord_logs_token_enc`); test shows both coexist |
| Backup scheduler unchanged | PASS | Backup code not modified except helper re-exports (`dbBackup.js`) |
| Backup suite | PASS: 118/118 | `test-db-backup` |
| Backup secret box | PASS: 13/13 | `test-backup-secretbox` |
| Python bot `scripts/discord_backup.py` | Not run | Separate process with its own `BACKUP_BOT_TOKEN`; not used by the logging system. Two bots may be in the same server, which is allowed |
| Duplicate scheduler | PASS (by design) | Only one logging worker, started from `index.js`. Backup scheduler is separate |
| Admin settings GET leaked backup token ciphertext | **Fixed** (filter), HTTP test BLOCKED | `isHiddenSettingKey` (unit PASS) |

---

## 7. Build and regression results

### 7.1 Frontend build

| Check | Result |
|-------|--------|
| Full Vite build | **BLOCKED**: `vite` and `qrcode` not installed; registry unreachable from sandbox |
| Full application module graph (esbuild, third-party packages external) | PASS: exit 0 |
| Discord page bundles and runs in a browser with the real `api.js` and `ui.jsx` | PASS (22/22, desktop and phone) |
| Real application stylesheet, contrast, dropdown contrast | **NOT TESTED**: the harness uses simplified CSS |

### 7.2 Browser UI results (22 checks, 0 failed)

Checks per viewport (desktop 1280 px, phone 375 px): no horizontal scroll; token field
type password and empty; masked token only; connected status and username; three channel
cards; test-log disabled for disabled channel; save disabled while empty; disconnect
disabled until `DISCONNECT` is typed; disconnect sends DELETE with the confirm body; unusable
saved token shows re-enter warning; no uncaught errors.

Mutation check: the harness was run against the **old** page code. The disconnect body
check **failed**, which shows the test detects the original defect.

### 7.3 Test counts by file (sweep of all 55 `scripts/test-*.mjs`)

| Status | Count | Files |
|--------|------:|-------|
| PASS | 36 | including the new Discord suites: `discord-logs` 61, `discord-phase2` 20, `discord-admin-auth` 12, `discord-order-hooks` 11, `discord-migration-upgrade` 5; plus `db-backup` 118, `backup-secretbox` 13, `order-lifecycle` 15, `recovered-refill` 13, `money` 19, `inr-order` 29, `provider-deposit-gate` 49, `sync-pricing` 22, `sync-scenarios` 25, `sync-schedule` 11, `youpi`, and others |
| SKIP (gated, not run) | 3 | `crypto-pg-credit`, `pg-balance-race`, `pg-integration` (need a disposable PostgreSQL test database and `PG_TEST_CONFIRM_FRESH=1`) |
| REFUSED | 1 | `inr-payment-ref-pg-app` (needs a `_test` PostgreSQL URL) |
| BLOCKED (file gate) | 4 | `backup-admin-ui`, `services-ui` (Playwright missing), `payment-observation-ui` (youpi absent), `pg-bridge-safety` (2 of 6 cases blocked: pg driver/youpi) |
| BLOCKED (missing packages) | 10 | `categories`, `customer-refills`, `customer-refills-ui`, `env-config`, `inr-gateway`, `order-recovery`, `payment-observation`, `restart-persistence`, `regressions` (express or playwright missing); `observation-pg-race` (needs disposable PG test DB and `pg` driver) |
| Helper child process (not a test) | 1 | `pg-integration.child` |

Notes on the rerun: `inr-auto-verify` now passes 52/52 (the support files were restored from
RC3; they had been removed by mistake during phase 1 and are back). `demo-cleanup` passes
1/1 when the stub is inherited by its child process (`NODE_OPTIONS`); it is a test-harness
change only.

Every pass above was obtained by running the script in this sandbox. None was assumed.

### 7.4 PostgreSQL

| Check | Result |
|-------|--------|
| Schema applies twice; new `orders.provider_fx_rate` and `order_financial_snapshots.fx_source` created | PASS (local test cluster 127.0.0.1:54329, scratch database, dropped after) |
| Discord outbox and snapshot **runtime** on PostgreSQL (`ON CONFLICT`, `CAST`, lease updates) | **NOT TESTED**: the `pg` driver is not installed here. The SQL uses standard syntax, but this is unverified |

---

## 8. Remaining blockers

1. **Express HTTP route tests** (admin Discord routes, settings GET filter, login/logout
   through real routes). Needs `express` in an isolated install, when network is allowed.
2. **Full Vite build** and the real application stylesheet (contrast, dropdowns). Needs
   `vite`, `qrcode`, and the lockfile install.
3. **Discord runtime on PostgreSQL** (outbox, snapshots, lease). Needs the `pg` driver and
   a disposable `_test` database.
4. **Live Discord delivery**: needs a test bot token and test server (procedure in
   `docs/DISCORD-LIVE-TEST-PROCEDURE.md`). Not requested in chat.
5. **Decisions needed from you**: partial-order refund policy (4.4); auth-event throttling
   (5); whether to plan a versioned keyring for key rotation (2).
6. **Backfill of historical exchange rates** is not possible; orders before this change use
   the labelled fallback.

**Production readiness: NOT READY.** Items 1–4 must pass before any deployment decision.
Items 5–6 need owner decisions.

---

## 9. Changed files

See `CHANGED-FILES-SHA256.txt` in the output folder for every file with its SHA-256.
