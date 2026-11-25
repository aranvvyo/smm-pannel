# Discord database backups

`scripts/discord_backup.py` sends a consistent PostgreSQL custom-format dump of
the panel's `DATABASE_URL` database on startup and every hour afterward.
Administrators can use `/backupnow` (one request per minute per server).
Attachments appear inside a purple Discord Components V2 container.

Requires Python, `discord.py>=2.6,<3`, `python-dotenv`, and a `pg_dump` version
compatible with the PostgreSQL server. The deployed service uses the existing
`/root/Bots/venv` environment. Install the bot with `bot` and
`applications.commands` scopes and allow View Channel, Send Messages, and Attach
Files in the destination channel. For a thread also allow Send Messages in Threads.

Place `BACKUP_BOT_TOKEN` and `BACKUP_CHANNEL_ID` in `/opt/instasmm/.backup.env`
(mode 0600). Database credentials load from `/opt/instasmm/.env`; the web panel
does not need to restart. Keep `.backup.env` out of source control.
Install `deployment/instasmm-backup.service` into `/etc/systemd/system`, then
run `systemctl daemon-reload` and `systemctl enable --now instasmm-backup`.
Inspect `journalctl -u instasmm-backup` for failures.

Temporary dumps are removed after each attempt. Oversized attachments fail with
a channel notice; failed hourly attempts are retried at the next interval.
Each dump is a complete database snapshot, not a backup of uploaded media or
server configuration. Restrict channel visibility to trusted administrators.

Restore into an empty PostgreSQL database with:

```sh
pg_restore --no-owner --no-acl --dbname=RESTORE_DATABASE instasmm-TIMESTAMP.dump
```
