-- Stage 5: equipment & maintenance, checklists, temperature logs, incidents, training,
-- customers & loyalty, customer feedback, Employee of the Month. Additive only.

-- ---------- equipment ----------
CREATE TABLE IF NOT EXISTS equipment (
  id               SERIAL PRIMARY KEY,
  name             TEXT NOT NULL,
  category         TEXT,
  serial_no        TEXT,
  location         TEXT,
  supplier_id      INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  purchase_date    DATE,
  warranty_until   DATE,
  cost             NUMERIC(12,2),
  status           TEXT NOT NULL DEFAULT 'working' CHECK (status IN ('working', 'broken', 'retired')),
  service_every_days INTEGER,
  next_service_date DATE,
  assigned_to      TEXT,
  notes            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS maintenance_logs (
  id             SERIAL PRIMARY KEY,
  equipment_id   INTEGER NOT NULL REFERENCES equipment(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL DEFAULT 'breakdown' CHECK (kind IN ('service', 'breakdown', 'repair')),
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  description    TEXT NOT NULL,
  vendor         TEXT,
  quote_amount   NUMERIC(12,2),
  cost           NUMERIC(12,2),
  downtime_hours NUMERIC(8,2),
  resolution     TEXT,
  document_id    INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  reported_by    TEXT,
  reported_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_by    TEXT,
  resolved_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS maintenance_logs_eq_idx ON maintenance_logs (equipment_id, reported_at);
ALTER TABLE documents ADD COLUMN IF NOT EXISTS ops BOOLEAN NOT NULL DEFAULT false;

-- ---------- checklists ----------
CREATE TABLE IF NOT EXISTS checklist_templates (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'opening' CHECK (kind IN ('opening', 'closing', 'cleaning', 'prep', 'other')),
  area       TEXT,
  frequency  TEXT NOT NULL DEFAULT 'daily' CHECK (frequency IN ('daily', 'weekly', 'monthly')),
  items      JSONB NOT NULL DEFAULT '[]',
  active     BOOLEAN NOT NULL DEFAULT true,
  sort       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS checklist_runs (
  id           SERIAL PRIMARY KEY,
  template_id  INTEGER NOT NULL REFERENCES checklist_templates(id) ON DELETE CASCADE,
  day          DATE NOT NULL,
  items        JSONB NOT NULL,        -- [{text, done, note}]
  status       TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'done', 'verified')),
  completed_by TEXT,
  completed_at TIMESTAMPTZ,
  verified_by  TEXT,
  verified_at  TIMESTAMPTZ,
  note         TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS checklist_runs_uniq ON checklist_runs (template_id, day);

INSERT INTO checklist_templates (name, kind, area, frequency, items, sort)
SELECT * FROM (VALUES
  ('Opening: dining area & counter', 'opening', 'Front of house', 'daily',
   '["Lights, fans and air-con on","Tables and chairs wiped and set","Floor swept and mopped","Menu boards and price tags correct","Cash drawer float counted and recorded","POS and card terminal working"]'::jsonb, 1),
  ('Opening: bar & kitchen', 'opening', 'Kitchen / bar', 'daily',
   '["Fridge and freezer temperatures logged","Coffee machine flushed and calibrated","Hand-wash station stocked (soap, towels)","Prep items within use-by date","Sanitiser buckets made up"]'::jsonb, 2),
  ('Closing: whole outlet', 'closing', 'All areas', 'daily',
   '["Food labelled, dated and stored","Equipment switched off / cleaned","Bins emptied and bin area clean","Toilets cleaned and stocked","Cash counted, recorded and kept safe","Doors, windows and gas locked / off"]'::jsonb, 3),
  ('Weekly deep clean', 'cleaning', 'Kitchen / bar', 'weekly',
   '["Fridge and freezer shelves cleaned","Coffee machine back-flushed with cleaner","Exhaust hood and filters cleaned","Dry store shelves cleaned, stock rotated"]'::jsonb, 4)
) AS v(name, kind, area, frequency, items, sort)
WHERE NOT EXISTS (SELECT 1 FROM checklist_templates);

-- ---------- temperature logs ----------
CREATE TABLE IF NOT EXISTS temp_units (
  id           SERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'chiller' CHECK (kind IN ('chiller', 'freezer', 'hot_holding', 'other')),
  min_c        NUMERIC(5,1),
  max_c        NUMERIC(5,1),
  equipment_id INTEGER REFERENCES equipment(id) ON DELETE SET NULL,
  active       BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS temp_logs (
  id          SERIAL PRIMARY KEY,
  unit_id     INTEGER NOT NULL REFERENCES temp_units(id) ON DELETE CASCADE,
  reading_c   NUMERIC(5,1) NOT NULL,
  in_range    BOOLEAN NOT NULL,
  action      TEXT,                 -- corrective action when out of range
  logged_by   TEXT,
  logged_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS temp_logs_unit_idx ON temp_logs (unit_id, logged_at);

-- ---------- incidents ----------
CREATE TABLE IF NOT EXISTS incidents (
  id           SERIAL PRIMARY KEY,
  kind         TEXT NOT NULL DEFAULT 'operational' CHECK (kind IN ('customer', 'safety', 'food_safety', 'equipment', 'operational')),
  occurred_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  description  TEXT NOT NULL,
  employee_id  INTEGER REFERENCES employees(id) ON DELETE SET NULL, -- staff involved, if any
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  action       TEXT,
  reported_by  TEXT,
  closed_by    TEXT,
  closed_at    TIMESTAMPTZ
);

-- ---------- training ----------
CREATE TABLE IF NOT EXISTS training_records (
  id           SERIAL PRIMARY KEY,
  employee_id  INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  skill        TEXT NOT NULL,
  completed_on DATE NOT NULL DEFAULT current_date,
  expires_on   DATE,
  note         TEXT,
  recorded_by  TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS training_emp_idx ON training_records (employee_id);

-- ---------- customers & loyalty ----------
CREATE TABLE IF NOT EXISTS customers (
  id                SERIAL PRIMARY KEY,
  name              TEXT NOT NULL,
  phone             TEXT,
  email             TEXT,
  birthday_month    INTEGER CHECK (birthday_month BETWEEN 1 AND 12),
  marketing_consent BOOLEAN NOT NULL DEFAULT false,
  consent_at        TIMESTAMPTZ,
  referral_code     TEXT,
  referred_by       INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  points            INTEGER NOT NULL DEFAULT 0,
  lifetime_points   INTEGER NOT NULL DEFAULT 0,
  visits            INTEGER NOT NULL DEFAULT 0,
  total_spend       NUMERIC(12,2) NOT NULL DEFAULT 0,
  last_visit_at     TIMESTAMPTZ,
  notes             TEXT,
  active            BOOLEAN NOT NULL DEFAULT true,   -- false = removed on request (details wiped)
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS customers_phone_uniq ON customers (phone) WHERE phone IS NOT NULL AND active;
CREATE UNIQUE INDEX IF NOT EXISTS customers_ref_uniq ON customers (upper(referral_code)) WHERE referral_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS loyalty_tx (
  id          SERIAL PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('earn', 'redeem', 'adjust', 'bonus')),
  points      INTEGER NOT NULL,
  spend       NUMERIC(12,2),
  note        TEXT,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS loyalty_tx_cust_idx ON loyalty_tx (customer_id, created_at);

CREATE TABLE IF NOT EXISTS vouchers (
  id           SERIAL PRIMARY KEY,
  code         TEXT NOT NULL,
  customer_id  INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  description  TEXT NOT NULL,
  value_type   TEXT NOT NULL DEFAULT 'amount' CHECK (value_type IN ('amount', 'percent', 'item')),
  value        NUMERIC(12,2),
  min_spend    NUMERIC(12,2),
  campaign     TEXT,
  points_cost  INTEGER,
  issued_by    TEXT,
  issued_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_on   DATE,
  status       TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'redeemed', 'cancelled')),
  redeemed_by  TEXT,
  redeemed_at  TIMESTAMPTZ,
  cancel_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS vouchers_code_uniq ON vouchers (upper(code));

CREATE TABLE IF NOT EXISTS feedback (
  id            SERIAL PRIMARY KEY,
  customer_id   INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  kind          TEXT NOT NULL DEFAULT 'compliment' CHECK (kind IN ('compliment', 'complaint', 'suggestion')),
  rating        INTEGER CHECK (rating BETWEEN 1 AND 5),
  channel       TEXT,                 -- in person, Google review, social media, phone...
  comment       TEXT NOT NULL,
  employee_id   INTEGER REFERENCES employees(id) ON DELETE SET NULL,  -- staff member named, if any
  verified      BOOLEAN NOT NULL DEFAULT false,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  recovery_action TEXT,
  follow_up     TEXT,
  created_by    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_by   TEXT,
  resolved_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS feedback_emp_idx ON feedback (employee_id, created_at);

-- ---------- Employee of the Month ----------
CREATE TABLE IF NOT EXISTS eotm_periods (
  id             SERIAL PRIMARY KEY,
  period         TEXT NOT NULL,       -- YYYY-MM
  status         TEXT NOT NULL DEFAULT 'review' CHECK (status IN ('review', 'approved')),
  weights        JSONB NOT NULL,
  winner_employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  tie_break_note TEXT,
  award          TEXT,
  announcement   TEXT,
  created_by     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by    TEXT,
  approved_at    TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS eotm_periods_uniq ON eotm_periods (period);

CREATE TABLE IF NOT EXISTS eotm_scores (
  id           SERIAL PRIMARY KEY,
  period_id    INTEGER NOT NULL REFERENCES eotm_periods(id) ON DELETE CASCADE,
  employee_id  INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  role_group   TEXT,
  provisional  BOOLEAN NOT NULL DEFAULT false,
  auto         JSONB NOT NULL DEFAULT '{}',   -- {category: {score, evidence}}
  manual       JSONB NOT NULL DEFAULT '{}',   -- {category: {score, reason, by}}
  total        NUMERIC(6,2),
  flags        JSONB NOT NULL DEFAULT '[]',
  correction   JSONB,                         -- staff request {text, at, answer}
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS eotm_scores_uniq ON eotm_scores (period_id, employee_id);

CREATE TABLE IF NOT EXISTS eotm_nominations (
  id           SERIAL PRIMARY KEY,
  period       TEXT NOT NULL,
  nominee_id   INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  nominator_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  reason       TEXT NOT NULL,
  created_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS eotm_nom_uniq ON eotm_nominations (period, nominator_id) WHERE nominator_id IS NOT NULL;

INSERT INTO settings (key, value) VALUES
  ('eotm_weights', '{"attendance":20,"service":20,"teamwork":15,"quality":15,"productivity":15,"initiative":10,"manager":5}'),
  ('eotm_min_service_days', '30'),
  ('loyalty_points_per_rm', '1'),
  ('loyalty_tiers', '[{"name":"Member","min":0},{"name":"Silver","min":500},{"name":"Gold","min":1500}]'),
  ('loyalty_referral_bonus', '50'),
  ('loyalty_birthday_bonus', '100')
ON CONFLICT (key) DO NOTHING;
