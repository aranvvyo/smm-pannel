# Live Discord test procedure (safe, non-production)

Status: **BLOCKED until a private test server and a test bot exist.** Do not use production
channels, production bot tokens, or real customer data. Do not paste a bot token into chat.

## Prerequisites
- A **private** Discord server created only for testing. Nobody outside you is a member.
- A **separate** Discord application and bot for testing (not the production bot).
- Three test channels: `#test-orders`, `#test-auth`, `#test-profit`. Only the test bot can post there.
- A **disposable** database. Use a copy of the schema with test data only; never the production database. Use a separate `BACKUP_ENCRYPTION_KEY` for the test server, not the production key.
- A test server environment (`DB_FILE` pointing to the disposable database). Do not change
  production environment variables.

## Steps
1. Start a **local** instance with the disposable database and test key.
2. Admin → Discord → paste the test bot token → Save → **Test bot connection**.
   Expect *Connected* with the test bot's name.
3. For each test channel: paste its ID → Save → **Check access** (expect *Can view & send*)
   → turn on Enabled → Save → **Send test log** (expect a test embed in that channel only).
4. **Order-created embed:** create one order on the test instance against a test supplier
   (or the demo supplier). Expect one "New order placed" in `#test-orders`. Run a status sync again and confirm there is no second message.
5. **Profit embed:** complete one test order. Expect one profit report in `#test-profit`
   with the stored exchange rate. Cancel another test order; expect a "closed" notice, not a
   profit.
6. **Authentication embed:** log in as a test customer, log out, attempt a wrong password.
   Expect three events in `#test-auth`, with the email masked and no password or token.
7. **Retry behaviour:** temporarily remove the bot's Send Messages permission in `#test-orders`,
   create one order, expect a *no send permission* status and a `failed` row (permanent).
   Restore the permission and use **Send test log** to confirm recovery. For a temporary
   failure, stop the network to the test server briefly and confirm pending rows retry and
   then deliver.
8. **Rate limit:** click Send test log twice within 30 s; expect the second click to be
   refused with a clear message.
9. **Cleanup:** disconnect the test bot (type DISCONNECT), delete the disposable database,
   and revoke the test bot token in the Developer Portal.

## Record
For each step, record: date, step, expected, actual, PASS / FAIL / BLOCKED. Attach nothing
that contains a token, a password, or an unmasked email.
