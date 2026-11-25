# Payment Observation — setup and verification

Implementation is staged for review. Nothing in this package authorizes deployment,
restarting production, enabling INR deposits or changing live credentials.

## Temporary FamPay Gmail setup

1. Deploy the reviewed store and gateway changes only after the owner's approval.
   Preserve both live `.env` files, databases, encryption keys and existing credentials.
   Use the existing Node 22 store runtime and Node 24 gateway runtime. Install from
   each lockfile with `npm ci`. Build the store with `npm run build`.
2. Configure the store server's `YOUPI_ADMIN_API_TOKEN` with the gateway's existing
   `ADMIN_API_TOKEN`, without printing it or putting it in client code. Use the
   existing loopback `YOUPI_OBSERVATION_API_URL=http://127.0.0.1:6100`.
3. Keep INR maintenance, `YOUPI_ENABLED` and `YOUPI_AUTO_CREDIT` disabled while
   preparing the integration. Observation switches alone do not activate deposits.
4. In Admin → Payment Observation, enter the confirmed receiving UPI ID and payee
   name. No receiving address has been invented. Enable the correct receiving account.
5. In Google Cloud, enable Gmail API, configure OAuth consent and create a Web
   application OAuth client. Register exactly:
   `https://instasmm.store/youpi-gmail/oauth/callback`.
   If the consent app is in testing, authorize the intended mailbox as a test user.
   Follow Google's current consent/verification requirements for your app type.
6. In the store admin, save the client ID and client secret, then Connect Gmail and
   authorize the mailbox that actually receives FamPay bank credit emails. The
   requested scopes are `gmail.readonly` and `userinfo.email`. The secret is write-only.
   Gmail does not read SMS. Having OAuth access alone does not establish that the
   mailbox receives credit alerts.
7. Add a Gmail alert profile with the exact From address from an authentic credit
   email and the receiving account. Add a receiving account suffix/VPA text hint
   when present. Do not guess FamPay's sender or invent a sample notification.
   Save with Gmail enabled and Android disabled for the initial test.
8. Paste a redacted real alert in Test a credit alert format. This is a parse preview
   only: it cannot authenticate the sender, create a payment, or credit a wallet.
   The current conservative parser requires a currency-labelled amount, incoming
   credit wording, and one 12-digit UTR/RRN/reference. Different or incomplete
   formats go to manual review and require a reviewed parser extension.
9. Check mailbox status. Authentication expiry, permission failure and missing
   sender configuration have distinct status codes. A real Gmail API fetch must
   succeed. Sender validation requires Google's DMARC-pass authentication result
   aligned to the configured From domain. A forwarded or unauthenticated alert is
   not automatically trusted.
10. After a real sample parses and mailbox access is confirmed, schedule the
    approved controlled payment. Enable checkout/auto-credit and remove INR
    maintenance only as part of that approved test. Create a new deposit, pay the
    exact amount and reconcile the receiving bank record, UTR, gateway match,
    deposit, single wallet credit and single ledger entry. Replayed/dual-source
    observations must produce no second credit. A failed test returns to maintenance.

No genuine FamPay email, Google OAuth consent or real bank payment was available
during implementation. Synthetic fixtures demonstrate software behavior, not
actual FamPay compatibility or bank settlement.

## Switch later to MobiKwik Merchant SMS

1. Use a compatible Android device (minimum Android 8 / API 26) that actually
   receives the merchant's incoming cellular bank/credit SMS. App push notifications
   and cellular SMS are separate channel choices; Gmail cannot substitute for SMS.
2. Install the supplied signed v2 test APK. It was compiled and its v2/v3 signatures
   verified. It has not been installed on a physical device here. The test build
   uses an ephemeral signing certificate: an old differently signed installation
   may need uninstall/reinstall. Use a maintained signing key for long-term releases.
3. Enable SMS permission for cellular alerts, notification-listener access only
   for configured app notifications, foreground/background operation and suitable
   battery settings. OEM restrictions must be checked on the actual phone.
4. In the store admin, select the receiving account and Generate / refresh pairing
   QR. Scan it with the v2 observer or enter the public HTTPS server and session ID
   manually. The rendezvous expires after five minutes and is single-use. Refreshing
   revokes pending pair requests. It contains no permanent enrollment credential.
5. Compare the phone's six-digit confirmation code and enter it in the store
   admin to Approve device. A pending device cannot settle payments. The phone and
   server derive the HMAC key with P-256 ECDH + HKDF; only public keys travel in
   enrollment responses. Keys are encrypted in the gateway DB and phone Keystore.
6. Add an SMS profile using the exact sender from a genuine MobiKwik Merchant/bank
   credit SMS, bound to the receiving account. For push alerts use APP and the
   verified Android package instead. Package/sender allowlists reach the device
   through authenticated heartbeat responses, so changing the source/profile does
   not require rebuilding the payment system or hardcoding FamPay.
7. Enable Android (optionally retain Gmail). Wait for a recent heartbeat and verify
   permissions shown in the admin. The phone's diagnostic action tests connection
   only; it never fabricates a bank credit. Use the admin parse preview on a redacted
   genuine SMS, then perform an approved small payment and bank reconciliation.
8. Revoke a device before replacing it. Revocation removes its server signing key.
   Pair a replacement using a fresh QR and approval. Old v1 devices/unsigned
   heartbeats are intentionally unsupported and must re-pair with v2.
9. Offline phone events are encrypted, bounded to 100, retried in bounded batches,
   and retain their original alert timestamp. Alerts outside the matching window
   or too old are not automatically credited; reconcile them manually.

MobiKwik Merchant and FamPay package/sender/alert compatibility remain unverified
until genuine alerts arrive from the actual account/device. No provider-specific
regex or sender has been asserted without that evidence.

## Matching, review and migrations

Only enabled sources, exact configured senders and active receiving-account
bindings can match. Personal numeric SMS senders are refused. Multiple amounts,
missing/ambiguous references, debit/refund/reversal/OTP messages, wrong accounts,
wrong amounts, stale timestamps, expired payments and overlapping attempts do not
settle a payment. Original Gmail internalDate / SMS / notification timestamps are
preserved; the first active customer on another account is never guessed.

New gateway tables are additive `observation_*` tables. Existing payment data and
schemas remain in place. The store adds `inr_reference_claims`; its primary key
arbitrates concurrent manual/webhook claims inside the same status/wallet/ledger
transaction. Existing verified deposits are also checked before claiming. There
is no destructive backfill. The gateway's reference receipt, payment transition
and delivery outbox commit atomically. Duplicate sources can corroborate a matched
payment without creating another success event or wallet credit.

The manual-review queue exposes reason codes, amount/UTR when safely extracted,
source and time, not raw inbox contents or secrets. Acknowledge review records
never credits a wallet. Use existing authorized deposit verification only after
independent reconciliation. Outbox delivery is retryable; the store webhook is
idempotent. Browser callbacks and parser previews never authorize payment.

## Validation commands

Store: `npm test`, `npm run test:observation`, `npm run test:recovery`, `npm run build`.
Gateway: `npm test`, `npm run test:observation`, `npm run typecheck`.
Run tests in an isolated checkout with no live `.env` and with temporary databases.
`DOTENV_CONFIG_PATH=/dev/null DATABASE_URL='' NODE_ENV=test` prevents accidentally
loading a production PostgreSQL connection in store tests.

The PostgreSQL race regression is `scripts/test-observation-pg-race.mjs`; it refuses
unless an explicitly supplied disposable database name ends `_test` and
`PG_TEST_CONFIRM_FRESH=1`. Never supply the live database.

Optional browser test: install Playwright and jsQR locally and run
`scripts/test-payment-observation-ui.mjs` with their module paths in
`OBSERVATION_PLAYWRIGHT_MODULE` and `OBSERVATION_JSQR_MODULE`. It serves the built
frontend on an ephemeral loopback port and mocks all API calls. It tested 390px
and 1440px layouts and decoded the actual pairing SVG. It does not claim a phone
camera scan or actual Google authorization.

For Android, `node scripts/build-android-apk.js` uses a JDK and Android SDK/build
tools. Build output includes an APK protocol/hash manifest checked by the admin
APK download endpoint; missing/stale builds do not produce a fake APK fallback.

References: [YouPI-PG](https://github.com/youpi-pg/YouPI-PG),
[Google OAuth web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server),
[Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes).
