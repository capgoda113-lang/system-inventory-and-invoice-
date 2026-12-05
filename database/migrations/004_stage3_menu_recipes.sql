-- Stage 3: menu, recipes (incl. prep batches).
-- Additive only.

INSERT INTO settings (key, value) VALUES
  ('target_food_cost_pct', '30')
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

-- A recipe belongs to a menu item or to a prep stock item (sauce, syrup, cooked topping).
-- New versions are added, never overwritten; the newest version effective today is used.
CREATE TABLE IF NOT EXISTS recipes (
  id             SERIAL PRIMARY KEY,
  menu_item_id   INTEGER REFERENCES menu_items(id) ON DELETE CASCADE,
  prep_item_id   INTEGER REFERENCES items(id) ON DELETE CASCADE,
  version        INTEGER NOT NULL DEFAULT 1,
  effective_from DATE NOT NULL DEFAULT current_date,
  yield_qty      NUMERIC(12,3) NOT NULL DEFAULT 1 CHECK (yield_qty > 0),
  portion_note   TEXT,
  method         TEXT,
  created_by     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(menu_item_id, prep_item_id) = 1)
);
CREATE INDEX IF NOT EXISTS recipes_menu_idx ON recipes (menu_item_id, effective_from DESC, version DESC);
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
