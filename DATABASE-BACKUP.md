# Hourly database backup to Discord

InstaSMM can back up its PostgreSQL database every hour and post the archive to a
Discord channel. This document covers setup, how it works, restoring an archive,
and the limits you must know about before relying on it.

This feature is **not deployed**. Nothing in this release changes production.

> **Check before enabling.** This repository also contains an older backup bot,
> `scripts/discord_backup.py` (documented in `docs/DISCORD_BACKUPS.md`), which posts an
> hourly dump to a Discord channel and answers `/backupnow`. Running both posts two
> archives of the same database every hour. Choose one: disable the other's schedule and
> channel, or point them at different private channels. Do not run both into a channel
> that is not restricted to administrators. The older bot's channel ID has a hardcoded
> default in the script; check it before relying on it.

## What is created

- A PostgreSQL **custom-format archive** made with `pg_dump --format=custom`
  (`--no-owner --no-privileges`), so it can be restored with `pg_restore`.
- The archive is validated before it is sent: it must be non-empty, `pg_restore --list`
  must read it, and the number of table data entries must match the number of
  public tables in the database read just before the dump.
- Each run posts one Discord message: an embed plus the archive as an attachment.
  The embed shows status, trigger (Automatic or Manual), created time, size, filename,
  database type, duration and footer `PostgreSQL archive · Hourly protection · InstaSMM`.

The database is only read. The dump takes a consistent read snapshot and does not
change any table.

## Status meanings

| Status shown | Meaning |
|---|---|
| Running | A backup is in progress. |
| Backup Created | The archive was created and validated, and is waiting to be uploaded. |
| Uploading | The archive is being sent to Discord. |
| Delivered | Discord confirmed the message. The local copy has been removed. |
| Backup created · Discord delivery failed | The archive exists locally but Discord did not confirm the upload. It is kept and retried on later runs. |
| Failed | The archive could not be created or validated. Nothing was uploaded. |
| Interrupted | The server restarted before the run finished. |

A backup is never reported as delivered unless Discord returned a message ID.

## Schedule

- One scheduler per server process. Starting it twice does nothing.
- The first automatic run happens 2 minutes after boot, so the website is not delayed.
- Then it runs every configured interval: 1 (default), 2, 3, 6, 12 or 24 hours.
- Manual runs use the same lock, so a manual and an automatic run never overlap.
  A second request while one is running is refused with HTTP 409.
- A run that was in progress when the server stopped is marked Interrupted on the next start.
- A failed upload is retried on later runs, at most 10 attempts in total. After 72 hours
  without delivery, the local copy is removed and the history says so.
- Within one run, Discord calls are retried at most 3 times: rate limits (HTTP 429) wait
  for Discord's `retry_after` (capped at 30 s), server errors and network errors back off.
  Client errors (400, 401, 403, 404) are not retried.
- History keeps the most recent 500 rows.

## Setup

### 1. Create the Discord bot

1. Open the Discord Developer Portal, create an application, and add a **Bot**.
2. Copy the bot token. Do not share it, and do not put it in a file or chat.
3. Invite the bot to your server with these permissions only: **View Channel**,
   **Send Messages**, **Attach Files**.
4. In Discord, enable **Developer Mode** (User Settings → Advanced), then right-click
   the backup channel → **Copy Channel ID**.

### 2. Set the server key (once)

The bot token is stored encrypted in the database. The encryption key lives only in
the server environment:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Set the output as `BACKUP_ENCRYPTION_KEY` in the server environment (Render:
Environment tab), then restart. Keep a copy in your password manager.

**Do not change this key after saving a token.** A different key cannot decrypt the
saved token; you would have to save the token again.

### 3. Enter the settings in the admin panel

Admin → Settings → **Database backup (Discord)**:

- Automatic backups enabled (on/off)
- Frequency (hourly by default)
- Discord Channel ID
- Discord bot token (write-only; leave blank later to keep the saved one)
- **Save settings**, then **Test Discord connection**
- **Back up now** for a manual run

The page shows the scheduler state, next scheduled backup, last successful backup,
last file size, last error, and the history.

The test button checks that the token is accepted and that the bot can see the channel.
It does **not** post a message. The first real backup confirms posting and file permissions.

### 4. Server requirements

- `DATABASE_URL` must be a PostgreSQL URL. Without it the job refuses to run.
- The **`pg_dump` and `pg_restore` binaries must be installed on the server**, and
  `pg_dump` must be the same major version as the database server or newer.
  If they are missing, every backup fails with "pg_dump is not installed on this server". The job does
  not install anything. On Render this usually means adding PostgreSQL client tools to the
  build or using a Docker image that includes them.
- `psql` must also be installed (used for the table count).

## Restoring an archive

Restore into a **new, empty database**. Never restore over the live database as a
first step. Do not run any restore automatically.

```sh
# 1. Check the archive is readable (no database needed)
pg_restore --list instasmm-db-20261124-041400Z-automatic.dump | head

# 2. Create an empty target database (use a different name from production)
createdb -h HOST -U USER instasmm_restore_check

# 3. Restore into it
pg_restore --no-owner --no-privileges -d "postgres://USER:PASSWORD@HOST:5432/instasmm_restore_check?sslmode=require" \
  instasmm-db-20261124-041400Z-automatic.dump

# 4. Compare, then decide how to proceed. Replacing production is a manual decision.
```

There is no one-click restore in this release. That is deliberate: restoring replaces data,
and the restore path needs a fresh backup, explicit confirmation, and a review of
which tables and customer data will change.

## Limits and risks

- **Discord upload size.** A standard bot can upload about 10 MB per message. If the
  archive is larger, the run records "above the upload limit", keeps the file locally
  for 72 hours, and does not send it. Check the size in the first backup. Larger
  databases need a different transport (not included).
- **Retention in Discord.** Messages in Discord are never deleted by this feature.
  Delete old ones yourself if the channel fills up.
- **Local disk.** Archives are written to `data/backups/` and removed after delivery.
  The temporary folder is cleaned on start. Failed archives can take up to 72 hours of disk.
  Before each run the server checks two limits and refuses to dump if either is hit, so
  the run is recorded as Failed with the reason and no archive is written:
  - free space on the backup disk must be at least **2 GB** (`minFreeBytes`);
  - the backup folder must hold less than **5 GB** of archives (`maxLocalBytes`).
  A finished dump larger than 5 GB is also discarded. These are fixed defaults in code.
- **Multiple server instances.** Automatic backups use a shared slot per interval, stored
  in the database. Each instance computes the same slot number, and only the first to
  claim it runs; the others skip. So two instances do not both back up in the same
  interval. Two residual cases remain: instances whose clocks differ by more than the
  interval's boundary can claim neighbouring slots, and a manual run is never blocked by
  another instance. To avoid any overlap, set `BACKUP_SCHEDULER=off` on every instance
  except one. Manual backups still work on the others.
- **Sensitive content.** The archive contains the whole database, including customer
  data and hashed passwords. Anyone with access to the Discord channel can download it.
  Restrict the channel to administrators.
- **Real delivery is not verified in this release.** Automated tests use a local mock of
  the Discord API. The first real run must be checked in the actual channel.

## Security

- The bot token is encrypted with AES-256-GCM (random IV per save, authentication tag).
  The key comes only from `BACKUP_ENCRYPTION_KEY`.
- The token is never returned by any API, never logged, never stored in browser storage,
  and never shown in the page. The input is cleared after each save. A blank token field
  keeps the saved token.
- Only authenticated administrators can read the backup status or change settings.
- Database credentials reach `pg_dump` through its environment, not its command line.
- Error text is scrubbed of the token, the database password and any connection string
  before it is stored or logged.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `BACKUP_ENCRYPTION_KEY` | Yes, to save a token | Encryption key for the token (at least 32 characters). |
| `DATABASE_URL` | Yes, for backups | PostgreSQL URL that `pg_dump` reads. |
| `BACKUP_DISPLAY_TIMEZONE` | No | Timezone for times in Discord messages (default `Asia/Kolkata`). |
| `DISCORD_API_BASE` | No | Discord API base URL (default `https://discord.com/api/v10`). Only for tests. |
| `BACKUP_SCHEDULER` | No | Set to `off` on extra server instances so only one runs automatic backups. |

## Real delivery test

The first real Discord upload must be checked by a person in a private test channel, using
a database that contains no customer data. Follow `docs/DATABASE-BACKUP-REAL-DELIVERY-TEST.md`.
Until that test is recorded, real delivery is not verified.

## Tests

```sh
npm run test:backup     # secret box + real PostgreSQL dump/restore + mock Discord (needs PostgreSQL)
npm run test:ui         # admin card and selector in Chromium (needs Playwright and esbuild)
npm test                # existing suite; includes the secret box test
```

`test:backup` uses `TEST_PG_URL` (default `postgres://postgres@127.0.0.1:54329/postgres`). It
exits with code 3 when PostgreSQL is unreachable, instead of reporting a false pass.
It creates and drops its own temporary databases; it never touches the configured `DATABASE_URL`.
