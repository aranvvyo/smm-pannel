import asyncio
import logging
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlsplit

import discord
from discord import app_commands
from discord.ext import tasks
from dotenv import load_dotenv


load_dotenv(Path(__file__).resolve().parents[1] / '.env')
load_dotenv(Path(__file__).resolve().parents[1] / '.backup.env', override=True)
CHANNEL_ID = int(os.environ.get('BACKUP_CHANNEL_ID', '1562321155103395942'))
logger = logging.getLogger('instasmm.backup')


async def create_dump(destination):
    environment = os.environ.copy()
    database = urlsplit(environment['DATABASE_URL'])
    environment.update({
        'PGHOST': database.hostname or 'localhost',
        'PGPORT': str(database.port or 5432),
        'PGUSER': unquote(database.username or ''),
        'PGPASSWORD': unquote(database.password or ''),
        'PGDATABASE': unquote(database.path.lstrip('/')),
        'PGCONNECT_TIMEOUT': '20',
    })
    for key, value in parse_qsl(database.query):
        if key in {'sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'channel_binding'}:
            environment[f'PG{key.upper()}'] = value
    process = await asyncio.create_subprocess_exec(
        'pg_dump', '--format=custom', '--no-owner', '--no-acl',
        '--file', str(destination), env=environment,
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
    )
    try:
        await asyncio.wait_for(process.communicate(), timeout=300)
    except BaseException:
        if process.returncode is None:
            process.kill()
        await process.wait()
        raise
    if process.returncode:
        raise RuntimeError('PostgreSQL dump failed; check database access and pg_dump version.')
    if not destination.stat().st_size:
        raise RuntimeError('PostgreSQL produced an empty backup.')


def backup_view(filename, size, reason):
    timestamp = int(datetime.now(timezone.utc).timestamp())
    view = discord.ui.LayoutView(timeout=None)
    view.add_item(discord.ui.Container(
        discord.ui.TextDisplay('## 💾 InstaSMM · Database Backup'),
        discord.ui.TextDisplay(
            f'**Status** · <a:comp:1562324263715872788> Complete\n**Trigger** · {reason}\n'
            f'**Created** · <t:{timestamp}:F>\n'
            f'**Size** · {size / 1024 / 1024:.2f} MB'
        ),
        discord.ui.Separator(),
        discord.ui.File(f'attachment://{filename}'),
        discord.ui.TextDisplay('-# PostgreSQL archive • Hourly protection • InstaSMM'),
        accent_colour=0x8B5CF6,
    ))
    return view


class BackupClient(discord.Client):
    def __init__(self):
        super().__init__(intents=discord.Intents.none())
        self.tree = app_commands.CommandTree(self)
        self.backup_lock = asyncio.Lock()
        self.destination = None

    async def setup_hook(self):
        self.destination = await self.fetch_channel(CHANNEL_ID)
        guild = discord.Object(id=self.destination.guild.id)
        self.tree.copy_global_to(guild=guild)
        await self.tree.sync(guild=guild)
        self.hourly_backup.start()

    async def on_ready(self):
        logger.info('Backup bot connected; channel=%s', CHANNEL_ID)

    async def send_backup(self, reason):
        async with self.backup_lock:
            with tempfile.TemporaryDirectory(prefix='instasmm-backup-') as directory:
                filename = datetime.now(timezone.utc).strftime('instasmm-%Y%m%d-%H%M%S.dump')
                path = Path(directory) / filename
                await create_dump(path)
                size = path.stat().st_size
                if size > self.destination.guild.filesize_limit:
                    raise RuntimeError('Backup exceeds this Discord server’s attachment limit.')
                attachment = discord.File(path, filename=filename)
                try:
                    message = await self.destination.send(
                        file=attachment, view=backup_view(filename, size, reason),
                        allowed_mentions=discord.AllowedMentions.none(),
                    )
                finally:
                    attachment.close()
                logger.info('Backup uploaded: %s (%s bytes)', message.id, size)
                return message

    @tasks.loop(hours=1)
    async def hourly_backup(self):
        try:
            await self.send_backup('Automatic · every hour')
        except Exception:
            logger.exception('Hourly database backup failed')
            try:
                await self.destination.send(
                    '⚠️ InstaSMM database backup failed. Check the backup service logs.',
                    allowed_mentions=discord.AllowedMentions.none(),
                )
            except discord.HTTPException:
                logger.exception('Could not deliver backup failure notice')

    @hourly_backup.before_loop
    async def before_backups(self):
        await self.wait_until_ready()

    async def close(self):
        self.hourly_backup.cancel()
        await super().close()


client = BackupClient()


@client.tree.command(name='backupnow', description='Back up the InstaSMM database now.')
@app_commands.guild_only()
@app_commands.default_permissions(administrator=True)
@app_commands.checks.has_permissions(administrator=True)
@app_commands.checks.cooldown(1, 60, key=lambda interaction: interaction.guild_id)
async def backupnow(interaction: discord.Interaction):
    await interaction.response.defer(ephemeral=True, thinking=True)
    if client.backup_lock.locked():
        await interaction.followup.send('A backup is already running.', ephemeral=True)
        return
    try:
        message = await client.send_backup(f'Manual · {interaction.user.id}')
    except Exception:
        logger.exception('Manual database backup failed')
        await interaction.followup.send('Backup failed. Check the backup service logs.', ephemeral=True)
        return
    await interaction.followup.send(f'✅ Backup uploaded: {message.jump_url}', ephemeral=True)


@backupnow.error
async def backup_error(interaction: discord.Interaction, error: app_commands.AppCommandError):
    if isinstance(error, app_commands.CommandOnCooldown):
        message = f'Please wait {error.retry_after:.0f} seconds before another backup.'
    else:
        message = 'Only server administrators can run this command.'
    await interaction.response.send_message(message, ephemeral=True)


if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO)
    if not os.environ.get('DATABASE_URL'):
        raise RuntimeError('DATABASE_URL must point to the live InstaSMM PostgreSQL database.')
    client.run(os.environ['BACKUP_BOT_TOKEN'], log_handler=None)
