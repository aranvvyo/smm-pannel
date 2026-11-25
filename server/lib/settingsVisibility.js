// Settings rows that must never be returned by the generic admin settings API.
// Backup and Discord keys have their own masked endpoints. Apirone credentials are
// listed in routes/admin.settings.js.
const HIDDEN_PREFIXES = ['backup_', 'discord_logs_'];
const HIDDEN_KEYS = ['apirone_account_id', 'apirone_transfer_key', 'apirone_webhook_token'];

export function isHiddenSettingKey(key) {
  const k = String(key || '');
  return HIDDEN_KEYS.includes(k) || HIDDEN_PREFIXES.some((p) => k.startsWith(p));
}
