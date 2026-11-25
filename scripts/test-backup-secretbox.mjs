// Encryption at rest for the Discord bot token (server/lib/secretBox.js).
// Pure: no database, no network.
import { encryptSecret, decryptSecret, secretKeyConfigured, SecretKeyMissingError } from '../server/lib/secretBox.js';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}${detail ? ' ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' ' + detail : ''}`); }
};

const KEY = 'backup-test-key-0123456789abcdefghijk';
const env = { BACKUP_ENCRYPTION_KEY: KEY };
const TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.GabcDE.secret-token-value-01234';

console.log('\nsecret box');

check('key is required: unset → not configured', secretKeyConfigured({}) === false);
check('key shorter than 32 chars is rejected', secretKeyConfigured({ BACKUP_ENCRYPTION_KEY: 'short' }) === false);
check('key of 32+ chars is accepted', secretKeyConfigured(env) === true);

let threw = null;
try { encryptSecret(TOKEN, {}); } catch (e) { threw = e; }
check('encrypting without a key throws SecretKeyMissingError', threw instanceof SecretKeyMissingError, threw ? `(${threw.message.slice(0, 40)}…)` : '');
check('the missing-key message names the variable, not a value', threw && threw.message.includes('BACKUP_ENCRYPTION_KEY') && !threw.message.includes(TOKEN));

const blob = encryptSecret(TOKEN, env);
check('stored form uses the versioned prefix', blob.startsWith('enc:v1:'));
check('ciphertext does not contain the plaintext token', !blob.includes(TOKEN) && !blob.includes('secret-token-value'));
check('round-trip returns the exact token', decryptSecret(blob, env) === TOKEN);
check('a second encryption differs (fresh IV)', encryptSecret(TOKEN, env) !== blob);

const tampered = blob.slice(0, -2) + (blob.endsWith('AA') ? 'BB' : 'AA');
let tamperErr = null;
try { decryptSecret(tampered, env); } catch (e) { tamperErr = e; }
check('tampered ciphertext is rejected (GCM tag)', tamperErr instanceof Error);
check('tamper error does not reveal the token', tamperErr && !String(tamperErr.message).includes('secret-token'));

let wrongKeyErr = null;
try { decryptSecret(blob, { BACKUP_ENCRYPTION_KEY: 'a-different-key-0123456789abcdefghij' }); } catch (e) { wrongKeyErr = e; }
check('wrong key is rejected with a generic message', wrongKeyErr && /could not be decrypted/.test(wrongKeyErr.message));

let badFormat = null;
try { decryptSecret('plain-text-token-not-encrypted', env); } catch (e) { badFormat = e; }
check('a value without the prefix is not treated as a secret', badFormat && /unknown format/.test(badFormat.message));

console.log(`\nsecret box: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
