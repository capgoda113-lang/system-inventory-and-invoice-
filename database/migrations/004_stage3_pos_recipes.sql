-- Stage 3: menu, modifiers, recipes (incl. prep batches), POS orders, payments, cash drawer shifts.
-- Additive only.

INSERT INTO settings (key, value) VALUES
  ('sales_tax_pct', '0'),
  ('service_charge_pct', '0'),
  ('service_charge_dine_in_only', 'true'),
  ('cash_rounding', 'true'),
  ('discount_limit_pct', '20'),
  ('target_food_cost_pct', '30'),
  ('receipt_footer', '"Thank you! Khob khun ka"')
ON CONFLICT (key) DO NOTHING;


CREATE TABLE IF NOT EXISTS menu_categories (
  id     SERIAL PRIMARY KEY,
  name   TEXT NOT NULL,
  sort   INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS menu_categories_name_uniq ON menu_categories (lower(name));

CREATE TABLE IF NOT EXISTS menu_items (
  id          SERIAL PRIMARY KEY,
  category_id INTEGER REFERENCES menu_categories(id) ON DELETE SET NULL,
  name        TEXT NOT NULL,
  description TEXT,
  price       NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (price >= 0),
  sku         TEXT,
  sort        INTEGER NOT NULL DEFAULT 0,
  available   BOOLEAN NOT NULL DEFAULT true,
  active      BOOLEAN NOT NULL DEFAULT true,
  seasonal    BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS menu_items_name_uniq ON menu_items (lower(name)) WHERE active;

CREATE TABLE IF NOT EXISTS modifier_groups (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  required   BOOLEAN NOT NULL DEFAULT false,
  multi      BOOLEAN NOT NULL DEFAULT true,
  active     BOOLEAN NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS modifiers (
  id       SERIAL PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES modifier_groups(id) ON DELETE CASCADE,
  name     TEXT NOT NULL,
  price    NUMERIC(10,2) NOT NULL DEFAULT 0,
  sort     INTEGER NOT NULL DEFAULT 0,
  active   BOOLEAN NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS menu_item_modifier_groups (
  menu_item_id INTEGER NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  group_id     INTEGER NOT NULL REFERENCES modifier_groups(id) ON DELETE CASCADE,
  PRIMARY KEY (menu_item_id, group_id)
);

-- A recipe belongs to a menu item, a modifier (e.g. extra shot) or a prep stock item (sauce, syrup).
-- New versions are added, never overwritten; the newest version effective today is used.
CREATE TABLE IF NOT EXISTS recipes (
  id             SERIAL PRIMARY KEY,
  menu_item_id   INTEGER REFERENCES menu_items(id) ON DELETE CASCADE,
  modifier_id    INTEGER REFERENCES modifiers(id) ON DELETE CASCADE,
  prep_item_id   INTEGER REFERENCES items(id) ON DELETE CASCADE,
  version        INTEGER NOT NULL DEFAULT 1,
  effective_from DATE NOT NULL DEFAULT current_date,
  yield_qty      NUMERIC(12,3) NOT NULL DEFAULT 1 CHECK (yield_qty > 0),
  portion_note   TEXT,
  method         TEXT,
  created_by     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(menu_item_id, modifier_id, prep_item_id) = 1)
);
CREATE INDEX IF NOT EXISTS recipes_menu_idx ON recipes (menu_item_id, effective_from DESC, version DESC);
CREATE INDEX IF NOT EXISTS recipes_mod_idx ON recipes (modifier_id, effective_from DESC, version DESC);
CREATE INDEX IF NOT EXISTS recipes_prep_idx ON recipes (prep_item_id, effective_from DESC, version DESC);

CREATE TABLE IF NOT EXISTS recipe_lines (
  id        SERIAL PRIMARY KEY,
  recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  item_id   INTEGER NOT NULL REFERENCES items(id),
  qty       NUMERIC(12,4) NOT NULL CHECK (qty > 0),
  waste_pct NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (waste_pct >= 0 AND waste_pct < 100),
  note      TEXT
);
CREATE INDEX IF NOT EXISTS recipe_lines_recipe_idx ON recipe_lines (recipe_id);
CREATE INDEX IF NOT EXISTS recipe_lines_item_idx ON recipe_lines (item_id);

CREATE TABLE IF NOT EXISTS pos_shifts (
  id             SERIAL PRIMARY KEY,
  cashier        TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  opened_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  opening_float  NUMERIC(12,2) NOT NULL DEFAULT 0,
  closed_at      TIMESTAMPTZ,
  expected_cash  NUMERIC(12,2),
  counted_cash   NUMERIC(12,2),
  variance       NUMERIC(12,2),
  note           TEXT,
  closed_by      TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS pos_shifts_one_open ON pos_shifts (cashier) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS orders (
  id              SERIAL PRIMARY KEY,
  order_no        TEXT NOT NULL UNIQUE,
  channel         TEXT NOT NULL DEFAULT 'takeaway' CHECK (channel IN ('dine_in', 'takeaway', 'pickup', 'delivery')),
  table_no        TEXT,
  customer_name   TEXT,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'void')),
  kitchen_status  TEXT NOT NULL DEFAULT 'new' CHECK (kitchen_status IN ('new', 'preparing', 'ready', 'served')),
  subtotal        NUMERIC(12,2) NOT NULL DEFAULT 0,
  discount        NUMERIC(12,2) NOT NULL DEFAULT 0,
  discount_reason TEXT,
  discount_by     TEXT,
  service_charge  NUMERIC(12,2) NOT NULL DEFAULT 0,
  tax             NUMERIC(12,2) NOT NULL DEFAULT 0,
  rounding        NUMERIC(6,2) NOT NULL DEFAULT 0,
  total           NUMERIC(12,2) NOT NULL DEFAULT 0,
  cost            NUMERIC(12,2),
  refunded        NUMERIC(12,2) NOT NULL DEFAULT 0,
  note            TEXT,
  cashier         TEXT,
  shift_id        INTEGER REFERENCES pos_shifts(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ,
  void_reason     TEXT,
  voided_by       TEXT
);
CREATE INDEX IF NOT EXISTS orders_created_idx ON orders (created_at);
CREATE INDEX IF NOT EXISTS orders_status_idx ON orders (status, kitchen_status);

CREATE TABLE IF NOT EXISTS order_lines (
  id           SERIAL PRIMARY KEY,
  order_id     INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id INTEGER REFERENCES menu_items(id) ON DELETE SET NULL,
  name         TEXT NOT NULL,
  category     TEXT,
  qty          NUMERIC(10,2) NOT NULL CHECK (qty > 0),
  unit_price   NUMERIC(10,2) NOT NULL,
  modifiers    JSONB NOT NULL DEFAULT '[]',
  line_total   NUMERIC(12,2) NOT NULL,
  note         TEXT,
  cost         NUMERIC(12,4),
  refunded_qty NUMERIC(10,2) NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS order_lines_order_idx ON order_lines (order_id);
CREATE INDEX IF NOT EXISTS order_lines_menu_idx ON order_lines (menu_item_id);

CREATE TABLE IF NOT EXISTS order_payments (
  id         SERIAL PRIMARY KEY,
  order_id   INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL DEFAULT 'payment' CHECK (kind IN ('payment', 'refund')),
  method     TEXT NOT NULL,
  amount     NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  tendered   NUMERIC(12,2),
  change     NUMERIC(12,2),
  reference  TEXT,
  reason     TEXT,
  cashier    TEXT,
  shift_id   INTEGER REFERENCES pos_shifts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_payments_order_idx ON order_payments (order_id);
CREATE INDEX IF NOT EXISTS order_payments_created_idx ON order_payments (created_at);
