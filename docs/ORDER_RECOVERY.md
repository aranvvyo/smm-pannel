# Manual historical order recovery

Open **Admin → Order Recovery** and search an existing customer's exact email.
If the old account is gone, the owner must register a current account first.
Recovery never creates accounts, changes passwords, credits UPI receipts, changes
wallet balances or spending totals, inserts wallet ledger rows, or places supplier
orders. There is no bulk import or automatic status updater for recovered records.

Enter the historical service name and a source/evidence note. Leave unavailable
quantity, date, target and identifiers blank. Unknown status is the default;
any other status requires a separate evidence note. `COMPLETED` is an admin's
recorded assessment of that evidence, never an automatic claim. Original panel
order ID and original **supplier** order ID are separate fields. Payment method
is historical context, not proof of payment or an instruction to credit money.

Recovered records are stored in `recovered_orders`, outside live order accounting
and provider polling. The normal order history API merges them with current orders.
Missing prices/progress/dates remain unknown. Admin identity, timestamp and evidence
are retained; customers see a manually imported badge but no supplier IDs or evidence.
The existing financial reports continue to count current ledger-backed orders only.

Duplicates are blocked by a canonical content fingerprint, case-insensitive original
panel ID within the user, and supplier order ID within its provider. Imports also
check existing current-order identifiers. Without original identifiers, distinct or
inconsistent transcriptions cannot be proven to be the same old order: check the
user's displayed history and source evidence before importing. No edit/delete path
or automatic retry can silently rewrite recovery evidence.

## Refill

Map the exact current service, provider and provider service ID only when supported
by the old evidence. Refill remains blocked unless the supplier order ID, target,
quantity, order date and evidenced COMPLETED/PARTIAL status are present and the current
service advertises refill support. An explicit admin confirmation is required and
calls only `adapter.refill(original_supplier_order_id)`, never order placement.
The atomic request claim prevents concurrent duplicate calls. A request/reference
is recorded separately; the imported historical order status stays unchanged.
Uncertain outcomes and repeated requests are blocked for manual supplier review.
Supplier availability and refill warranty cannot be reconstructed from lost data.

## Validation and rollout

Use a secret-free temporary source copy and dependencies installed there. Run
`npm run test:recovery` with Node 22+. Tests use only SQLite `:memory:` fixtures,
real admin session/allowlist middleware, and fake suppliers. The test loader prevents
the production database bootstrap from importing. Do not invoke the application
entry point for tests. Run `npm run build` in the temporary release tree.

Both schema files include additive `CREATE TABLE/INDEX IF NOT EXISTS` statements.
The existing app startup applies them after an authorized rollout. No historical
orders are imported by startup. Do not run the INR migration scripts for this feature.
