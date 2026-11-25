-- Additive only; run after backup, read-only precheck and owner deployment approval.
-- Durable refill claims; separate from delivery and wallet status.
CREATE TABLE IF NOT EXISTS order_refills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  requested_by INTEGER NOT NULL REFERENCES users(id),
  state TEXT NOT NULL CHECK(state IN ('REQUESTING','REQUESTED','UNKNOWN','REJECTED')),
  provider_reference TEXT,
  reason_code TEXT,
  requested_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_refills_open_order ON order_refills(order_id) WHERE state IN ('REQUESTING','REQUESTED','UNKNOWN');
CREATE INDEX IF NOT EXISTS idx_refills_history ON order_refills(order_id,requested_at);
