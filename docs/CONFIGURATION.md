

## InstaSMM managed payment observation

See `PAYMENT_OBSERVATION.md` in this documentation directory. The store backend uses
`YOUPI_OBSERVATION_API_URL=http://127.0.0.1:6100` and `YOUPI_ADMIN_API_TOKEN`
(the gateway's private `ADMIN_API_TOKEN`). Set these only in the store server environment.
Never prefix either value with `VITE_`. The gateway/Gmail services share the existing
YouPI `.env`, encryption key and SQLite database.

Public gateway URL, source switches, exact sender/profile bindings, receiving account
and pairing sessions are configured from the store admin at `/admin/payment-observation`.
The v2 device flow does not use `ANDROID_ENROLLMENT_SECRET`; do not paste a permanent
enrollment secret into a QR or browser form. Gmail uses OAuth, not an email password.
