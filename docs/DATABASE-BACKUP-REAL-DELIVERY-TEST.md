# Real Discord delivery test for the database backup

Purpose: confirm that one real backup archive is posted to Discord, that the embed looks
right, and that the stored bot token works. This test is **not** done by the automated
suite, which uses a local mock. Do not mark real delivery as verified until this checklist
is completed and signed off.

## Rules before you start

1. **Use a non-production database.** The archive contains every table, including customer
   data and password hashes. Use a staging or test database that holds only synthetic
   data (for example a Neon branch seeded with test accounts), or an empty test database.
   Never run this test against the live production database or send its contents anywhere.
2. **Use a private test channel.** Create a new Discord server or channel that only the
   tester can read. Do not use the operations, customer-support or public channels.
3. **Use a bot made for this test.** Create a separate Discord application and bot for the
   test. Do not reuse the production bot or any token that is already in use elsewhere.
4. **Never paste the token into chat, tickets, files, or commits.** Enter it only in the
   admin form on the test server.
5. **Only the bot permissions listed below.** View Channel, Send Messages, Attach Files.
   Do not grant Administrator.
6. **Record results without secrets.** Write down the time, the Discord message ID, the
   file size and the result. Do not record the token, the channel invite, or the archive.

7. **Turn off the older bot for the test.** Do not run `scripts/discord_backup.py` against
   the test server while this test runs, so the test channel receives only one archive.

## Steps

| # | Action | Expected result | Recorded |
|---|---|---|---|
| 1 | Create the private test channel; note its Channel ID (Developer Mode → Copy Channel ID). | Channel exists, only the tester can read it. | |
| 2 | Create the bot, invite it with View Channel, Send Messages, Attach Files only. | Bot appears in the channel's member list. | |
| 3 | Set `BACKUP_ENCRYPTION_KEY` on the **test** server only (32+ random characters), restart. | Server starts; the key is not printed in logs. | |
| 4 | Set `DATABASE_URL` to the **non-production** test database. | Backup status page loads. | |
| 5 | In Admin → Settings → Database backup: enter the Channel ID and the bot token, enable automatic backups, Save. | "Saved" message. The token field is empty afterwards and shows "Saved (hidden)". | |
| 6 | Click **Test Discord connection**. | Success: bot user and channel are confirmed. No message is posted to the channel. | |
| 7 | Click **Back up now**. | Status goes Running → Uploading → Delivered. | |
| 8 | Look at the test channel. | One message: title "🗄️ InstaSMM · Database Backup", fields Status, Trigger (Manual), Created, Size, Filename, Database, Duration, footer "PostgreSQL archive · Hourly protection · InstaSMM", and the `.dump` file attached. | |
| 9 | Download the attached file and check it: `pg_restore --list FILE` runs without error. | Table of contents is listed. | |
| 10 | Restore into a **new empty** database (never the production one): `pg_restore --no-owner --no-privileges -d <new db URL> FILE`. | Restore finishes without errors; table counts match the source test database. | |
| 11 | Check the history row in the admin page. | Status Delivered; Size and Filename shown; no error text. | |
| 12 | Check the server log for the token. Search for the first 6 characters of the token. | Not found. | |
| 13 | Negative test: save a deliberately wrong token, run Back up now. | Status "Backup created · Discord delivery failed" with a 401 message. The archive is kept locally. The channel receives nothing. Restore the correct token afterwards. | |
| 14 | Delete the test messages and the test archive file from the server's `data/backups/` folder once the test is signed off. | Folder holds no test archives. | |

## What to record in the release note

- Date and time of the successful run, Discord message ID, and archive size in MB.
- Result of steps 9, 10, 12 and 13.
- Name of the person who ran it.
- Do not record the token or the database URL.

## Failure triage

| Message shown | Likely cause |
|---|---|
| "Discord rejected the bot token" (401) | Wrong token saved, or the token was reset in the Developer Portal. |
| "The bot does not have permission to view this channel" (403) | Bot not invited, or the channel is private to other roles. |
| "The channel was not found" (404) | Wrong Channel ID. |
| "Backup is … above the Discord upload limit" | Archive larger than about 10 MB. See the size limit in `DATABASE-BACKUP.md`. |
| "pg_dump is not installed on this server" | Install PostgreSQL client tools on the test server. |
| "Server is missing BACKUP_ENCRYPTION_KEY" | Key not set or too short (under 32 characters). |
