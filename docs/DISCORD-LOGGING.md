# Discord logging (orders, profit, login/logout)

Admin → **Discord** (sidebar). Configure everything in the dashboard. No `.env` or
server file edits are needed after the one-time server setup below.

## One-time server setup
1. `BACKUP_ENCRYPTION_KEY` must be set (32+ characters). The bot token is encrypted
   with it. Keep the key in the server environment, never in the database. Changing
   the key makes the saved token unreadable; re-enter the token after a change.
2. Deploy the code. On start, the schema adds two tables: `discord_outbox` and
   `order_financial_snapshots`. This is additive only (`CREATE TABLE IF NOT EXISTS`).
   No existing table or row is changed.

## Discord side
1. In the Discord Developer Portal, create an application and a bot. Copy the bot
   token. Do not paste it into chat or a file.
2. Invite the bot to your server with **View Channel** and **Send Messages** on each
   log channel (channel settings → Permissions).
3. In Discord, enable Developer Mode (User Settings → Advanced). Right-click each
   channel → **Copy Channel ID**.

## Dashboard steps
1. Discord → Bot configuration → paste the token → **Save token**.
2. **Test bot connection**. Status should read *Connected* with the bot's username.
3. For each channel card (Order Logs, Login / Logout Logs, Product Cost & Profit Logs):
   paste the Channel ID → **Save** → **Check access** → turn on **Enabled** → **Save**
   → **Send test log**.

## What is sent
- **Order Logs**: "New order placed" once per order, after the order is saved. Failed or
  rolled-back orders send nothing.
- **Product Cost & Profit Logs**: one report per order closure (completed, partial,
  canceled, failed or refunded). Only completed orders are titled as profit.
- **Login / Logout Logs**: customer and admin login, logout (when the logout route is
  called), failed and blocked attempts. Emails are masked (`a***@e***.com`). Passwords,
  hashes, tokens, cookies, OTPs and IP addresses are never included.

## Profit methodology
- Revenue = the customer's debit in the transaction ledger (`type = 'order'`).
- Refunds = `type = 'refund'` rows for the same order.
- Realized revenue = revenue − refunds.
- Cost = the supplier's reported charge (`orders.provider_charge`). USD charges are converted at the exchange rate **stored when the charge was first recorded** (`orders.provider_fx_rate`). Orders recorded before this change have no stored rate; for them the rate at closure is used and the report says so ("FX warning"). INR charges are
  used as billed.
- Profit = realized revenue − cost. Margin = profit ÷ realized revenue × 100 (null when
  realized revenue is zero or less).
- Missing cost, demo-supplier cost, unsupported currency or a missing ledger row are
  labelled and no profit is reported. The estimated `base_cost_inr` is never used.
- Each closure is stored once per (order, status). Repeated callbacks do nothing.
- A refund larger than the customer charge is flagged on the report ("Notice"). No balance is changed.

## Reliability
- Events are written to `discord_outbox` in the same request path, after the business
  change is committed. A logging failure is caught and never affects orders, payments,
  status updates or logins.
- A worker on every instance sends pending events. A lease on each row ensures one
  instance sends it. Temporary failures (network, 429, 5xx) retry with backoff (30 s,
  doubling, capped at 1 h, up to 8 attempts). Permanent failures (401, 403, 404) are not
  retried. Discord's `retry-after` is honoured.
- Pending events survive restarts. If the bot is disconnected, events wait; disconnecting
  skips the pending events.
- Delivered rows are pruned after 30 days. Failed and skipped rows are pruned after 90 days.
- A Discord 429 stops the current delivery tick; remaining events wait for the next tick.
- Delivery is at-least-once: a crash between Discord accepting a message and the local "delivered" write can cause one duplicate. See docs/DISCORD-LOGGING-AUDIT-PHASE2.md.

## Encryption key and token
- The bot token is encrypted with `BACKUP_ENCRYPTION_KEY`. If that key changes, the dashboard shows "cannot be decrypted". Enter the bot token again. Nothing else is changed.
- Key backup and rotation procedure: docs/DISCORD-LOGGING-AUDIT-PHASE2.md, section 2.

## Known limits
- **Partial orders**: the ledger has no partial-refund or partial-fulfilment record today.
  Partial orders are labelled, and the report says that undelivered quantity may be
  included in revenue. The smallest safe change, if needed, is to write a `refund`
  ledger row with `ref_id` = order id for any partial refund. The snapshot already sums
  those rows.
- **Historical exchange rate**: orders recorded before the stored-rate change have no rate. No backfill is done (it would be invented). They use the closure rate, labelled.
- **Provider cost adjustments after closure** are not re-reported. The snapshot is
  frozen at closure.
- **Logout** is logged only when the logout route is called. Closed browsers without logout
  are not detectable.
- **Rate limiting** of admin test actions is shared across instances via the settings table (30 s per admin per action).
- **Older Python bot** (`scripts/discord_backup.py`) is a separate backup bot with its own
  token (`BACKUP_BOT_TOKEN`). This integration does not use or replace it.
