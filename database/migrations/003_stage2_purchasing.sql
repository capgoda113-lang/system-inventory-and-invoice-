-- Stage 2: purchase orders, goods received notes (deliveries), invoice matching.
-- Additive only.

INSERT INTO settings (key, value) VALUES
  ('po_approval_limit', '500'),
  ('grn_price_variance_pct', '10')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS purchase_orders (
  id             SERIAL PRIMARY KEY,
  po_no          TEXT NOT NULL UNIQUE,
  supplier_id    INTEGER NOT NULL REFERENCES suppliers(id),
  status         TEXT NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft', 'submitted', 'approved', 'sent', 'partial', 'completed', 'cancelled')),
  order_date     DATE NOT NULL DEFAULT current_date,
  expected_date  DATE,
  notes          TEXT,
  total          NUMERIC(12,2) NOT NULL DEFAULT 0,
  created_by     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_by   TEXT,
  submitted_at   TIMESTAMPTZ,
  approved_by    TEXT,
  approved_at    TIMESTAMPTZ,
  sent_at        TIMESTAMPTZ,
  closed_at      TIMESTAMPTZ,
  cancel_reason  TEXT
);
CREATE INDEX IF NOT EXISTS purchase_orders_supplier_idx ON purchase_orders (supplier_id);
CREATE INDEX IF NOT EXISTS purchase_orders_status_idx ON purchase_orders (status);

CREATE TABLE IF NOT EXISTS purchase_order_lines (
  id          SERIAL PRIMARY KEY,
  po_id       INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  line_no     INTEGER NOT NULL DEFAULT 1,
  item_id     INTEGER REFERENCES items(id) ON DELETE SET NULL,
  description TEXT NOT NULL,
  qty         NUMERIC(12,3) NOT NULL CHECK (qty > 0),
  unit        TEXT,
  units_per   NUMERIC(12,3) NOT NULL DEFAULT 1 CHECK (units_per > 0),
  unit_price  NUMERIC(14,4) NOT NULL DEFAULT 0,
  line_total  NUMERIC(12,2) NOT NULL DEFAULT 0,
  received_qty NUMERIC(12,3) NOT NULL DEFAULT 0,
  backordered BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS purchase_order_lines_po_idx ON purchase_order_lines (po_id);

CREATE TABLE IF NOT EXISTS goods_receipts (
  id           SERIAL PRIMARY KEY,
  grn_no       TEXT NOT NULL UNIQUE,
  po_id        INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL,
  supplier_id  INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  status       TEXT NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval', 'posted', 'rejected')),
  received_date DATE NOT NULL DEFAULT current_date,
  delivery_ref TEXT,
  notes        TEXT,
  needs_approval_reasons JSONB,
  received_by  TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by  TEXT,
  approved_at  TIMESTAMPTZ,
  reject_reason TEXT
);
CREATE INDEX IF NOT EXISTS goods_receipts_po_idx ON goods_receipts (po_id);

CREATE TABLE IF NOT EXISTS goods_receipt_lines (
  id           SERIAL PRIMARY KEY,
  grn_id       INTEGER NOT NULL REFERENCES goods_receipts(id) ON DELETE CASCADE,
  po_line_id   INTEGER REFERENCES purchase_order_lines(id) ON DELETE SET NULL,
  item_id      INTEGER REFERENCES items(id) ON DELETE SET NULL,
  description  TEXT NOT NULL,
  received_qty NUMERIC(12,3) NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  rejected_qty NUMERIC(12,3) NOT NULL DEFAULT 0 CHECK (rejected_qty >= 0),
  reject_reason TEXT,
  units_per    NUMERIC(12,3) NOT NULL DEFAULT 1,
  unit_price   NUMERIC(14,4) NOT NULL DEFAULT 0,
  ordered_price NUMERIC(14,4),
  batch        TEXT,
  exp          DATE,
  substitute_note TEXT
);
CREATE INDEX IF NOT EXISTS goods_receipt_lines_grn_idx ON goods_receipt_lines (grn_id);

ALTER TABLE documents ADD COLUMN IF NOT EXISTS grn_id INTEGER;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS po_id INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS invoices_po_idx ON invoices (po_id);
