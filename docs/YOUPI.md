# YouPI integration

YouPI lives at `/opt/youpi` with a separate Node 24 runtime and SQLite database
`/var/lib/youpi/youpi.sqlite`. It does not replace the panel's PostgreSQL database.
The services are `youpi@payment-api`, `youpi@checkout-portal`,
`youpi@merchant-admin`, and `youpi@gmail-observer`. All bind to loopback.

Nginx serves the SDK, checkout, checkout assets, and `/api/v1/` on
`https://instasmm.store`. Public `/api/v1/admin/` requests are blocked.
The merchant admin stays private at `127.0.0.1:6001`; access it through an SSH
tunnel. Its bearer credential is `ADMIN_API_TOKEN` in `/opt/youpi/.env`.
Never expose this credential in frontend source, URLs, or chat.

## Remaining activation steps

1. Configure the owner's confirmed UPI ID and payee name on the default receiving
   account. The shipped `merchant@upi` placeholder has been disabled.
2. Enable the Gmail API in the owner's Google Cloud project and create a web
   OAuth client. Register this exact redirect URI:
   `https://instasmm.store/youpi-gmail/oauth/callback`.
3. Configure the OAuth client in the private YouPI admin. Start its authenticated
   Gmail connection flow and authorize the mailbox receiving the bank alerts.
   A Google login password or app password is not a replacement for OAuth.
4. Confirm the Gmail observer recognizes an authentic credit alert for that
   receiving account. Check sender validation, UTR, amount and timestamp.
5. Test a controlled payment and independently reconcile it with bank records.
   YouPI is experimental observer software, not a bank settlement API.
6. Review payment-reference uniqueness before enabling automatic credits.
   The existing `docs/migrations/PREFLIGHT_inr_payment_ref_unique.sql` and
   `MIGRATION_inr_payment_ref_unique.sql` document the opt-in PostgreSQL guard.
7. Set `YOUPI_ENABLED=true` and `YOUPI_AUTO_CREDIT=true` only when the setup and
   tests are complete, then restart `instasmm`.

Current panel environment variables in `/opt/instasmm/.env`:

| Variable | Purpose |
| --- | --- |
| `YOUPI_ENABLED` | Route new INR deposits to hosted YouPI checkout |
| `YOUPI_AUTO_CREDIT` | Allow verified UPI webhooks to credit wallets |
| `YOUPI_API_URL` | Private core API URL, `http://127.0.0.1:6100` |
| `YOUPI_PUBLIC_URL` | Customer-facing origin, `https://instasmm.store` |
| `YOUPI_MERCHANT_ID` | Merchant identifier in the YouPI database |
| `YOUPI_WEBHOOK_SECRET` | Shared webhook HMAC secret; backend only |

The raw webhook endpoint is `/api/youpi-webhook`, mounted before JSON parsing.
It accepts only a valid HMAC and a matching stored payment ID, order ID, exact
INR amount, `method=UPI`, and twelve-digit UTR. COD cannot credit wallets.
The wallet receives the base credit, not the surcharge-inclusive payment.
Payment claiming, wallet arithmetic, and ledger insertion share one transaction.
Repeated deliveries do not credit again; reused YouPI UTRs are unique.

Creation failures leave a pending local deposit without a checkout binding;
no payment or wallet credit is assumed. The customer can request a new deposit.
Non-success webhooks acknowledge receipt without changing wallet balances.

Run isolated verification with:

```sh
/opt/instasmm/runtime/node scripts/test-youpi.mjs
```

Back up the panel's PostgreSQL database and `/var/lib/youpi` separately. The
existing hourly Discord bot backs up PostgreSQL only. Preserve `/opt/youpi/.env`
securely: its encryption key is needed to recover encrypted OAuth credentials.
