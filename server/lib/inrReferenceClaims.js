// Shared by manual INR verification and signed YouPI webhooks. The primary key
// arbitrates concurrent claims in PostgreSQL as well as SQLite. Call within the
// same transaction as deposit status, wallet arithmetic and ledger insertion.
export const INR_REFERENCE_CLAIM_SCHEMA = `CREATE TABLE IF NOT EXISTS inr_reference_claims (
  reference TEXT PRIMARY KEY,
  deposit_id BIGINT NOT NULL REFERENCES inr_deposits(id),
  created_at BIGINT NOT NULL
)`;
export function claimInrReference(db, reference, depositId, now=Date.now()) {
  const ref=String(reference).trim().toUpperCase();
  const result=db.prepare('INSERT INTO inr_reference_claims (reference,deposit_id,created_at) VALUES (?,?,?) ON CONFLICT(reference) DO NOTHING').run(ref,depositId,now);
  return result.changes===1;
}
