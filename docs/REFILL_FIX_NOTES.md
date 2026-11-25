# Refill button fix — notes (25 Oct 2026)

## Why the button was missing
The Refill block shows only when the server reports the service supports refill
(`services.refill = 1`). That flag comes from the supplier sync or from Admin ->
Services -> "Refill support (provider)". When it is 0, the order shows no button,
only "Refill is not offered for this service." Eligibility then also needs: order
COMPLETED or PARTIAL, a stored supplier order id, an active non-demo provider, and
the service mapped to the same provider. Those are the only conditions.

## What changed
- Orders page: unsupported services now show "Refill is not offered for this
  service." instead of nothing. Supported orders show the button, disabled with
  the reason when not eligible. Fixed a broken error-state updater after refresh.
- Backup (admin-imported) orders: customers now see a Refill button when eligible.
  Each backup order can be refilled once. Uncertain or refused outcomes block
  further attempts. The supplier is called only after a live status check.
  State lives on `recovered_orders` (`refill_state`, `refill_reference`).
- `GET /api/orders` and `GET /api/orders/recovered-N` include the refill view.
  `POST /api/orders/recovered-N/refill` runs the backup refill.
- New test: `scripts/test-recovered-refill.mjs` (13 checks, SQLite, fixture supplier).

## Not changed
- No refill gate was added: the package has no `REFILL_ENABLED` switch.
- Ordinary-order refill logic is unchanged.
- Admin backup refill (`/api/admin/order-recovery/:id/refill`) is unchanged.

## Verification
- Passed: `scripts/test-recovered-refill.mjs` (13/13), using a stubbed `dotenv`
  in the sandbox only.
- Blocked: `scripts/test-customer-refills.mjs` and the full `npm test` chain need
  `express` and other packages. The registry is unreachable from this sandbox.
- Not run: Vite build, browser UI tests, PostgreSQL tests, real supplier refill.

## Operator checklist
1. Admin -> Services: confirm "Refill support (provider)" is Yes for each service
   your supplier actually supports.
2. Confirm the provider is active and not the demo adapter.
3. For a backup order, confirm the service mapping matches the original supplier
   service id, and that the status is COMPLETED or PARTIAL.
