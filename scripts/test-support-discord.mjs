// Discord support button: ID validation, profile link, and which pages show it.
import assert from 'node:assert/strict';
import { normalizeDiscordUserId, discordProfileUrl, showDiscordFab } from '../client/src/lib/supportLinks.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok -', name); };

t('a bare 18-digit ID is accepted', () => {
  assert.deepEqual(normalizeDiscordUserId('1366824047534542910'), { ok: true, value: '1366824047534542910' });
});
t('a discord.com/users link is reduced to its ID', () => {
  assert.equal(normalizeDiscordUserId('https://discord.com/users/1366824047534542910/').value, '1366824047534542910');
});
t('surrounding spaces are trimmed', () => {
  assert.equal(normalizeDiscordUserId('  1366824047534542910 ').value, '1366824047534542910');
});
t('an empty value clears the setting', () => {
  assert.deepEqual(normalizeDiscordUserId('   '), { ok: true, value: '' });
});
t('too-short and non-numeric IDs are refused', () => {
  assert.equal(normalizeDiscordUserId('12345').ok, false);
  assert.equal(normalizeDiscordUserId('136682404753454291x').ok, false);
  assert.equal(normalizeDiscordUserId('@someone').ok, false);
});
t('a 21-digit ID is refused', () => {
  assert.equal(normalizeDiscordUserId('123456789012345678901').ok, false);
});
t('profile URL is built only from a valid ID', () => {
  assert.equal(discordProfileUrl('1366824047534542910'), 'https://discord.com/users/1366824047534542910');
  assert.equal(discordProfileUrl(''), '');
  assert.equal(discordProfileUrl('abc'), '');
});
t('button shows on My Orders, Deposit INR, Support and Notifications', () => {
  for (const p of ['/orders', '/deposit/inr', '/tickets', '/notifications']) assert.equal(showDiscordFab(p), true, p);
});
t('button stays hidden on every other page', () => {
  for (const p of ['/dashboard', '/order', '/deposit', '/wallet', '/profile', '/admin/orders', '/', '/orders-old']) {
    assert.equal(showDiscordFab(p), false, p);
  }
});

console.log(`\n${n} support-button checks passed`);
