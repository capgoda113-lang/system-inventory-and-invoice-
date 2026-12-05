-- CCROW Inventory schema (PostgreSQL / Supabase)
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'staff' CHECK (role IN ('admin', 'staff')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS items (
  id         SERIAL PRIMARY KEY,
  cat        TEXT NOT NULL DEFAULT 'Others',
  name       TEXT NOT NULL,
  unit       TEXT NOT NULL DEFAULT 'pcs',
  qty        NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (qty >= 0),
  min        NUMERIC(12,2) NOT NULL DEFAULT 5 CHECK (min >= 0),
  exp        DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Older databases created by the first version may lack these columns.
ALTER TABLE items ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE items ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE UNIQUE INDEX IF NOT EXISTS items_cat_name_uniq ON items (lower(cat), lower(name));

CREATE TABLE IF NOT EXISTS stock_movements (
  id         SERIAL PRIMARY KEY,
  item_id    INTEGER REFERENCES items(id) ON DELETE SET NULL,
  item_name  TEXT NOT NULL,
  change     NUMERIC(12,2) NOT NULL,
  qty_after  NUMERIC(12,2) NOT NULL,
  reason     TEXT NOT NULL DEFAULT 'adjust',
  note       TEXT,
  username   TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stock_movements_created_idx ON stock_movements (created_at DESC);
CREATE INDEX IF NOT EXISTS stock_movements_item_idx ON stock_movements (item_id);
