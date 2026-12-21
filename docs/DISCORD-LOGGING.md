# Discord integration (bot, logs, INR buttons)

Manage everything in Admin → **Discord**. No `.env` or source edit is needed after the
one-time server setup below.

## One-time server setup
1. `BACKUP_ENCRYPTION_KEY` must be set (32+ characters). The bot token is encrypted with it
   (AES-256-GCM). Saving a token is refused with a clear message when the key is missing.
   Keep the key in the server environment, never in the database. Changing the key makes the
   saved token unreadable; the dashboard says so and asks for the token again.
   - An older token saved in plain text is encrypted automatically at boot. No action needed.
2. Deploy the code. On start the schema adds `discord_outbox`, `discord_interaction_log`,
   `discord_activity`, `order_financial_snapshots` and three optional columns on
   `discord_outbox` (`channel_id`, `order_id`, `user_id`). All additions are
   `CREATE ... IF NOT EXISTS` / add-if-missing. No existing row is changed.
3. Optional: `DISCORD_PUBLIC_KEY` and `DISCORD_INR_ADMIN_IDS` (comma-separated Discord
   user IDs) to enable the INR approve/deny buttons. Without them the buttons are refused.

## Discord side
1. In the Discord Developer Portal create an application and a bot. Copy the bot token.
   Do not paste it into chat or a file.
2. Invite the bot with **View Channel** and **Send Messages** on each log channel.
3. Developer Mode → right-click the server → **Copy Server ID**; right-click each channel →
   **Copy Channel ID**.

## Dashboard steps
1. Discord → **Bot configuration** → paste the token → **Save token**.
2. **Test bot connection**. Status should read *Connected* with the bot's username and ID.
3. Paste the **Server (Guild) ID** → **Save server ID** → **Check server**. Status should read
   *Bot is in this server*.
4. For each channel card (Order Logs, Login / Logout Logs, Product Cost & Profit Logs,
   INR Payment Confirmations): paste the Channel ID → **Save** → **Check access** → turn on
   **Enabled** → **Save** → **Send test log**.
5. Use **Reconnect bot** after a restart or a Discord outage. It re-tests the token and the
   server and resumes queued notifications.
6. The **Bot notifications** switch stops all outgoing messages without deleting the token or
   the channel settings. Queued events wait, so nothing is lost.

## What is sent
- **Order Logs**: "New order placed" once per order, after the order is saved.
- **Product Cost & Profit Logs**: one report per order closure (completed, partial, canceled,
  failed or refunded). Only completed orders are titled as profit.
- **Login / Logout Logs**: customer and admin login, logout, failed and blocked attempts.
  Emails are masked (`a***@e***.com`). Passwords, hashes, tokens, cookies, OTPs and IP
  addresses are never included.
- **INR Payment Confirmations**: the "I have paid" claim with the UPI paynote, plus
  Approve / Different amount / Deny buttons for allowed Discord users.

## Activity log and health
- **Discord logs** shows every notification, button command and connection event with time,
  event ID, related order/customer, server and channel ID, status, error, attempts and the
  last attempt time. Filter by successful, failed, pending, notification, command or
  connection; search; use a date range; page through results.
- A failed or skipped notification can be **retried**. A delivered event is refused, so a
  retry can never create a duplicate message.
- **Connection health** shows bot online, API connectivity, server connection, last successful
  event, processed/failed/pending counts, duplicates prevented and the last error.
  Messages explain an invalid token, a missing permission, a missing server, a missing
  channel, a channel in another server, an unreachable Discord API or a rate limit.

## Profit methodology
- Revenue = the customer's debit in the transaction ledger (`type = 'order'`).
- Refunds = `type = 'refund'` rows for the same order.
- Realized revenue = revenue − refunds.
- Cost = the supplier's reported charge (`orders.provider_charge`). USD charges use the rate
  stored when the charge was first recorded (`orders.provider_fx_rate`). Older orders use the
  closure rate and the report says so ("FX warning").
- Profit = realized revenue − cost. Margin = profit ÷ realized revenue × 100.
- Missing cost, demo-supplier cost, unsupported currency or a missing ledger row are labelled
  and no profit is reported. The estimated `base_cost_inr` is never used.
- Each closure is stored once per (order, status). Repeated callbacks do nothing.

## Reliability and duplicate protection
- Events are written to `discord_outbox` after the business change is committed. A logging
  failure is caught and never affects orders, payments, status updates or logins.
- Each event has a unique idempotency key. A repeated call writes one row; the refused
  duplicate is counted on the health card.
- A worker on every instance sends pending events. A lease on each row ensures one instance
  sends it. Temporary failures (network, 429, 5xx) retry with backoff (30 s, doubling, capped
  at 1 h, up to 8 attempts). Discord's `retry-after` is honoured, and a 429 stops the tick.
- Token, channel and permission problems (401, 403, 404) are not retried every 15 s: the
  event waits for an admin fix, then the worker resumes.
- Inbound button clicks are stored by Discord interaction ID. A repeated delivery replays the
  first response and never acts twice.
- Delivered rows are pruned after 30 days; failed and skipped rows after 90 days; activity
  rows after 90 days.

## Known limits
- **Partial orders**: the ledger has no partial refund record. Partial orders are labelled,
  and the report says undelivered quantity may be included in revenue.
- **No gateway socket**: this integration uses the Discord REST API. "Bot online" means the
  last `GET /users/@me` test succeeded; there is no always-on WebSocket presence, so the bot
  is not shown as online in the member list. Slash commands are not implemented.
- **Delivery is at-least-once**: a crash between Discord accepting a message and the local
  "delivered" write can cause one duplicate. Discord has no dedupe key for bot messages.
- **Logout** is recorded only when the logout route is called.
- **Older Python bot** (`scripts/discord_backup.py`) is a separate backup bot with its own
  token (`BACKUP_BOT_TOKEN`). This integration does not use it.
