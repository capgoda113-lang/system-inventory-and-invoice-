-- Stage 1: roles, suppliers, item costing, stock counts, invoices, payments, audit log, settings.
-- Additive only: existing items, users and stock history are kept as they are.

-- ---------- users & roles ----------
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('admin', 'manager', 'storekeeper', 'finance', 'hr', 'cashier', 'kitchen', 'staff'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS full_name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;

-- ---------- settings ----------
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT
);
INSERT INTO settings (key, value) VALUES
  ('company_name', '"Cheevit Cheeva"'),
  ('currency', '"RM"'),
  ('count_variance_value_limit', '50'),
  ('invoice_price_variance_pct', '10'),
  ('expense_categories', '["Ingredients","Beverages","Packaging","Cleaning supplies","Utilities","Rent","Repairs & maintenance","Marketing","Delivery","Subscriptions & software","Staff welfare","Equipment","Other operating expenses"]'),
  ('departments', '["Kitchen","Bar","Bakery","Service counter","Store"]')
ON CONFLICT (key) DO NOTHING;

-- ---------- audit log ----------
CREATE TABLE IF NOT EXISTS audit_log (
  id        BIGSERIAL PRIMARY KEY,
  at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_id   INTEGER,
  username  TEXT,
  action    TEXT NOT NULL,
  entity    TEXT,
  entity_id TEXT,
  details   JSONB
);
CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log (at DESC);
CREATE INDEX IF NOT EXISTS audit_log_entity_idx ON audit_log (entity, entity_id);

-- ---------- suppliers ----------
CREATE TABLE IF NOT EXISTS suppliers (
  id                 SERIAL PRIMARY KEY,
  name               TEXT NOT NULL,
  contact_person     TEXT,
  phone              TEXT,
  email              TEXT,
  address            TEXT,
  reg_no             TEXT,
  tax_no             TEXT,
  payment_terms_days INTEGER NOT NULL DEFAULT 30 CHECK (payment_terms_days >= 0),
  delivery_days      TEXT,
  min_order          NUMERIC(12,2),
  bank_details       TEXT,
  notes              TEXT,
  active             BOOLEAN NOT NULL DEFAULT true,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS suppliers_name_uniq ON suppliers (lower(name));

-- ---------- items: catalogue & costing ----------
ALTER TABLE items ADD COLUMN IF NOT EXISTS sku TEXT;
ALTER TABLE items ADD COLUMN IF NOT EXISTS item_type TEXT NOT NULL DEFAULT 'ingredient';
ALTER TABLE items ADD COLUMN IF NOT EXISTS supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL;
ALTER TABLE items ADD COLUMN IF NOT EXISTS location TEXT;
ALTER TABLE items ADD COLUMN IF NOT EXISTS purchase_unit TEXT;
ALTER TABLE items ADD COLUMN IF NOT EXISTS units_per_purchase NUMERIC(12,3) NOT NULL DEFAULT 1 CHECK (units_per_purchase > 0);
ALTER TABLE items ADD COLUMN IF NOT EXISTS last_cost NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (last_cost >= 0);
ALTER TABLE items ADD COLUMN IF NOT EXISTS avg_cost NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (avg_cost >= 0);
ALTER TABLE items ADD COLUMN IF NOT EXISTS max_qty NUMERIC(12,2);
ALTER TABLE items ADD COLUMN IF NOT EXISTS reorder_qty NUMERIC(12,2);
ALTER TABLE items ADD COLUMN IF NOT EXISTS lead_time_days INTEGER;
ALTER TABLE items ADD COLUMN IF NOT EXISTS batch TEXT;
ALTER TABLE items ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE items ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;
CREATE UNIQUE INDEX IF NOT EXISTS items_sku_uniq ON items (lower(sku)) WHERE sku IS NOT NULL AND sku <> '';

-- ---------- stock ledger: cost and references ----------
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(14,4);
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS value NUMERIC(14,2);
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS department TEXT;
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS ref_type TEXT;
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS ref_id INTEGER;
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS batch TEXT;
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS exp DATE;
CREATE INDEX IF NOT EXISTS stock_movements_reason_idx ON stock_movements (reason, created_at);

-- ---------- stock counts ----------
CREATE TABLE IF NOT EXISTS stock_counts (
  id           SERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  category     TEXT,
  location     TEXT,
  blind        BOOLEAN NOT NULL DEFAULT true,
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'submitted', 'approved', 'cancelled')),
  note         TEXT,
  created_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_by TEXT,
  submitted_at TIMESTAMPTZ,
  approved_by  TEXT,
  approved_at  TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS stock_count_lines (
  id        SERIAL PRIMARY KEY,
  count_id  INTEGER NOT NULL REFERENCES stock_counts(id) ON DELETE CASCADE,
  item_id   INTEGER REFERENCES items(id) ON DELETE SET NULL,
  item_name TEXT NOT NULL,
  cat       TEXT,
  unit      TEXT,
  expected  NUMERIC(12,2) NOT NULL,
  counted   NUMERIC(12,2) CHECK (counted >= 0),
  unit_cost NUMERIC(14,4) NOT NULL DEFAULT 0,
  reason    TEXT,
  counted_by TEXT,
  UNIQUE (count_id, item_id)
);

-- ---------- documents (uploaded files) ----------
CREATE TABLE IF NOT EXISTS documents (
  id          SERIAL PRIMARY KEY,
  invoice_id  INTEGER,
  filename    TEXT NOT NULL,
  mime        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  sha256      TEXT NOT NULL,
  page_no     INTEGER NOT NULL DEFAULT 1,
  data        BYTEA NOT NULL,
  uploaded_by TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS documents_invoice_idx ON documents (invoice_id);
CREATE INDEX IF NOT EXISTS documents_sha_idx ON documents (sha256);

-- ---------- invoices, expenses, credit notes ----------
CREATE TABLE IF NOT EXISTS invoices (
  id              SERIAL PRIMARY KEY,
  kind            TEXT NOT NULL DEFAULT 'invoice' CHECK (kind IN ('invoice', 'receipt', 'credit_note', 'bill')),
  status          TEXT NOT NULL DEFAULT 'review'
                  CHECK (status IN ('review', 'pending_approval', 'posted', 'rejected', 'void')),
  supplier_id     INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  supplier_name   TEXT,
  invoice_no      TEXT,
  po_ref          TEXT,
  invoice_date    DATE,
  due_date        DATE,
  accounting_date DATE,
  category        TEXT,
  subtotal        NUMERIC(12,2) NOT NULL DEFAULT 0,
  discount        NUMERIC(12,2) NOT NULL DEFAULT 0,
  tax             NUMERIC(12,2) NOT NULL DEFAULT 0,
  total           NUMERIC(12,2) NOT NULL DEFAULT 0,
  currency        TEXT NOT NULL DEFAULT 'MYR',
  receive_stock   BOOLEAN NOT NULL DEFAULT false,
  notes           TEXT,
  ocr_text        TEXT,
  ocr_confidence  NUMERIC(5,1),
  ocr_fields      JSONB,
  duplicate_ok    BOOLEAN NOT NULL DEFAULT false,
  reject_reason   TEXT,
  paid_method     TEXT,
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_by     TEXT,
  verified_at     TIMESTAMPTZ,
  approved_by     TEXT,
  approved_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS invoices_status_idx ON invoices (status);
CREATE INDEX IF NOT EXISTS invoices_supplier_idx ON invoices (supplier_id);
CREATE INDEX IF NOT EXISTS invoices_date_idx ON invoices (invoice_date);

CREATE TABLE IF NOT EXISTS invoice_lines (
  id               SERIAL PRIMARY KEY,
  invoice_id       INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  line_no          INTEGER NOT NULL DEFAULT 1,
  description      TEXT NOT NULL DEFAULT '',
  item_id          INTEGER REFERENCES items(id) ON DELETE SET NULL,
  qty              NUMERIC(12,3) NOT NULL DEFAULT 1,
  unit             TEXT,
  unit_price       NUMERIC(14,4) NOT NULL DEFAULT 0,
  line_total       NUMERIC(12,2) NOT NULL DEFAULT 0,
  stock_qty        NUMERIC(12,3),
  expense_category TEXT,
  batch            TEXT,
  exp              DATE
);
CREATE INDEX IF NOT EXISTS invoice_lines_invoice_idx ON invoice_lines (invoice_id);
CREATE INDEX IF NOT EXISTS invoice_lines_item_idx ON invoice_lines (item_id);

-- Remembers which stock item a supplier's wording refers to, for faster matching next time.
CREATE TABLE IF NOT EXISTS supplier_item_map (
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  item_id     INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (supplier_id, description)
);

CREATE TABLE IF NOT EXISTS payments (
  id          SERIAL PRIMARY KEY,
  invoice_id  INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  paid_on     DATE NOT NULL,
  amount      NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  method      TEXT NOT NULL DEFAULT 'bank_transfer',
  reference   TEXT,
  document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  note        TEXT,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payments_invoice_idx ON payments (invoice_id);
