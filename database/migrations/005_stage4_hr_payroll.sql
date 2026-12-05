-- Stage 4: staff records, roster, attendance, leave and Malaysian payroll.
-- Additive only.

-- ---------- employees ----------
CREATE TABLE IF NOT EXISTS employees (
  id               SERIAL PRIMARY KEY,
  emp_no           TEXT NOT NULL,
  full_name        TEXT NOT NULL,
  preferred_name   TEXT,
  user_id          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ic_no            TEXT,                -- MyKad or passport number
  dob              DATE,
  gender           TEXT,
  citizenship      TEXT NOT NULL DEFAULT 'citizen' CHECK (citizenship IN ('citizen', 'pr', 'foreign')),
  phone            TEXT,
  email            TEXT,
  address          TEXT,
  emergency_name   TEXT,
  emergency_phone  TEXT,
  job_title        TEXT,
  department       TEXT,
  outlet           TEXT,
  manager_name     TEXT,
  employment_type  TEXT NOT NULL DEFAULT 'permanent'
                   CHECK (employment_type IN ('permanent', 'contract', 'part_time', 'casual', 'probation')),
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resigned', 'terminated')),
  start_date       DATE,
  confirm_date     DATE,
  end_date         DATE,
  pay_basis        TEXT NOT NULL DEFAULT 'monthly' CHECK (pay_basis IN ('monthly', 'daily', 'hourly')),
  basic_pay        NUMERIC(12,2) NOT NULL DEFAULT 0,   -- per month, day or hour depending on pay_basis
  normal_hours_per_day NUMERIC(5,2) NOT NULL DEFAULT 8,
  work_days_per_week   NUMERIC(3,1) NOT NULL DEFAULT 6,
  fixed_allowances JSONB NOT NULL DEFAULT '[]',        -- [{name, amount, type}]
  bank_name        TEXT,
  bank_account     TEXT,
  epf_no           TEXT,
  socso_no         TEXT,
  tax_no           TEXT,
  eis_exempt       BOOLEAN NOT NULL DEFAULT false,
  socso_24h        BOOLEAN NOT NULL DEFAULT true,      -- SOCSO 24-hour protection (employee pays), opt-out for locals
  epf_extra_pct    NUMERIC(5,2) NOT NULL DEFAULT 0,    -- voluntary extra employee EPF %
  tax_resident     BOOLEAN NOT NULL DEFAULT true,
  tax_marital      TEXT NOT NULL DEFAULT 'single' CHECK (tax_marital IN ('single', 'married_spouse_not_working', 'married_spouse_working')),
  tax_children     NUMERIC(4,1) NOT NULL DEFAULT 0,    -- qualifying children (relief units)
  tax_disabled     BOOLEAN NOT NULL DEFAULT false,
  tax_spouse_disabled BOOLEAN NOT NULL DEFAULT false,
  tax_extra_relief NUMERIC(12,2) NOT NULL DEFAULT 0,   -- TP1 yearly reliefs claimed
  tax_zakat_monthly NUMERIC(12,2) NOT NULL DEFAULT 0,
  prev_employer_income NUMERIC(12,2) NOT NULL DEFAULT 0, -- TP3, this year
  prev_employer_epf    NUMERIC(12,2) NOT NULL DEFAULT 0,
  prev_employer_pcb    NUMERIC(12,2) NOT NULL DEFAULT 0,
  clock_pin        TEXT,                               -- bcrypt hash of the kiosk PIN
  notes            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS employees_no_uniq ON employees (lower(emp_no));
CREATE UNIQUE INDEX IF NOT EXISTS employees_user_uniq ON employees (user_id) WHERE user_id IS NOT NULL;

-- Salary changes, promotions, transfers, disciplinary notes, contract changes.
CREATE TABLE IF NOT EXISTS employee_events (
  id           SERIAL PRIMARY KEY,
  employee_id  INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,          -- salary, promotion, transfer, disciplinary, contract, note
  effective_date DATE NOT NULL DEFAULT current_date,
  details      JSONB,
  note         TEXT,
  created_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS employee_events_emp_idx ON employee_events (employee_id, effective_date);

-- Restricted employee files (contract, IC/permit, certificates, MCs).
ALTER TABLE documents ADD COLUMN IF NOT EXISTS employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS doc_kind TEXT;
CREATE INDEX IF NOT EXISTS documents_employee_idx ON documents (employee_id);

-- ---------- roster & attendance ----------
CREATE TABLE IF NOT EXISTS public_holidays (
  day   DATE PRIMARY KEY,
  name  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shifts (
  id           SERIAL PRIMARY KEY,
  employee_id  INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  day          DATE NOT NULL,
  start_time   TIME NOT NULL,
  end_time     TIME NOT NULL,          -- earlier than start = ends next day
  break_mins   INTEGER NOT NULL DEFAULT 0,
  role         TEXT,
  outlet       TEXT,
  note         TEXT,
  created_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shifts_day_idx ON shifts (day, employee_id);

CREATE TABLE IF NOT EXISTS attendance (
  id           SERIAL PRIMARY KEY,
  employee_id  INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  day          DATE NOT NULL,
  shift_id     INTEGER REFERENCES shifts(id) ON DELETE SET NULL,
  clock_in     TIMESTAMPTZ,
  clock_out    TIMESTAMPTZ,
  break_mins   INTEGER NOT NULL DEFAULT 0,
  day_type     TEXT NOT NULL DEFAULT 'normal' CHECK (day_type IN ('normal', 'rest_day', 'public_holiday')),
  worked_hours NUMERIC(6,2),
  ot_hours     NUMERIC(6,2) NOT NULL DEFAULT 0,
  late_mins    INTEGER NOT NULL DEFAULT 0,
  early_mins   INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'pending', 'approved', 'rejected')),
  source       TEXT,                   -- self, kiosk, manager
  note         TEXT,
  correction   JSONB,                  -- staff request: {clock_in, clock_out, reason}
  approved_by  TEXT,
  approved_at  TIMESTAMPTZ,
  payroll_run_id INTEGER,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS attendance_emp_day_idx ON attendance (employee_id, day);

-- ---------- leave ----------
CREATE TABLE IF NOT EXISTS leave_types (
  id          SERIAL PRIMARY KEY,
  code        TEXT NOT NULL,
  name        TEXT NOT NULL,
  paid        BOOLEAN NOT NULL DEFAULT true,
  needs_document BOOLEAN NOT NULL DEFAULT false,
  -- days per year by completed years of service: [{years: 0, days: 8}, {years: 2, days: 12}, ...]; null = no fixed limit
  entitlement JSONB,
  carry_forward_max NUMERIC(5,1) NOT NULL DEFAULT 0,
  active      BOOLEAN NOT NULL DEFAULT true,
  sort        INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS leave_types_code_uniq ON leave_types (lower(code));

-- Manual adjustments: carried forward, extra days granted, expired.
CREATE TABLE IF NOT EXISTS leave_adjustments (
  id            SERIAL PRIMARY KEY,
  employee_id   INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  leave_type_id INTEGER NOT NULL REFERENCES leave_types(id),
  year          INTEGER NOT NULL,
  days          NUMERIC(5,1) NOT NULL,
  reason        TEXT,
  created_by    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS leave_requests (
  id            SERIAL PRIMARY KEY,
  employee_id   INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  leave_type_id INTEGER NOT NULL REFERENCES leave_types(id),
  start_date    DATE NOT NULL,
  end_date      DATE NOT NULL,
  half_day      BOOLEAN NOT NULL DEFAULT false,
  days          NUMERIC(5,1) NOT NULL,
  reason        TEXT,
  document_id   INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  decided_by    TEXT,
  decided_at    TIMESTAMPTZ,
  decision_note TEXT,
  created_by    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS leave_requests_emp_idx ON leave_requests (employee_id, start_date);

-- Employment Act 1955 minimums (s.60E annual, s.60F sick/hospitalisation, s.37 maternity, s.60FA paternity).
INSERT INTO leave_types (code, name, paid, needs_document, entitlement, carry_forward_max, sort) VALUES
  ('AL', 'Annual leave', true, false, '[{"years":0,"days":8},{"years":2,"days":12},{"years":5,"days":16}]', 0, 1),
  ('MC', 'Sick leave', true, true, '[{"years":0,"days":14},{"years":2,"days":18},{"years":5,"days":22}]', 0, 2),
  ('HL', 'Hospitalisation leave', true, true, '[{"years":0,"days":60}]', 0, 3),
  ('ML', 'Maternity leave', true, true, '[{"years":0,"days":98}]', 0, 4),
  ('PL', 'Paternity leave', true, false, '[{"years":0,"days":7}]', 0, 5),
  ('CL', 'Compassionate leave', true, false, '[{"years":0,"days":3}]', 0, 6),
  ('UL', 'Unpaid leave', false, false, NULL, 0, 7)
ON CONFLICT DO NOTHING;

-- ---------- statutory tables (versioned, editable) ----------
CREATE TABLE IF NOT EXISTS statutory_tables (
  id             SERIAL PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('epf', 'socso', 'eis', 'pcb', 'overtime')),
  effective_from DATE NOT NULL,
  data           JSONB NOT NULL,
  source         TEXT,
  reviewed_on    DATE,
  approved_by    TEXT,
  note           TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS statutory_tables_kind_idx ON statutory_tables (kind, effective_from);

INSERT INTO statutory_tables (kind, effective_from, data, source, reviewed_on, approved_by, note)
SELECT * FROM (VALUES
  ('epf', DATE '2025-10-01', '{
     "categories": {
       "citizen_under_60": {"employee_pct": 11, "employer_pct": 13, "employer_pct_above_5000": 12, "banded": true},
       "citizen_60_plus":  {"employee_pct": 0,  "employer_pct": 4,  "employer_pct_above_5000": 4,  "banded": true},
       "pr_under_60":      {"employee_pct": 11, "employer_pct": 13, "employer_pct_above_5000": 12, "banded": true},
       "pr_60_plus":       {"employee_pct": 5.5, "employer_pct": 6.5, "employer_pct_above_5000": 6, "banded": true},
       "foreign":          {"employee_pct": 2,  "employer_pct": 2,  "employer_pct_above_5000": 2,  "banded": false}
     },
     "bands": [{"up_to": 5000, "step": 20}, {"up_to": 20000, "step": 100}],
     "round": "up_to_ringgit"
   }'::jsonb, 'KWSP Third Schedule; foreign workers 2%/2% from Oct 2025 wages', DATE '2026-12-05', 'system', 'Starting values. Check against the KWSP contribution table before the first payroll.'),
  ('socso', DATE '2024-10-01', '{
     "ceiling": 6000, "band_step": 100,
     "categories": {
       "first":   {"employee_pct": 0.5, "employer_pct": 1.75},
       "second":  {"employee_pct": 0,   "employer_pct": 1.25},
       "foreign": {"employee_pct": 0.5, "employer_pct": 1.75}
     },
     "second_category_age": 60,
     "lindung_24h": {"from": "2026-06-01", "employee_pct": 0.75}
   }'::jsonb, 'PERKESO Act 4 schedule (ceiling RM6,000 from 1 Oct 2024); 24-hour protection 0.75% employee from 1 Jun 2026', DATE '2026-12-05', 'system', 'Amounts follow the RM100 bands (mid-point x rate). Compare with the PERKESO table for your first payroll.'),
  ('eis', DATE '2024-10-01', '{
     "ceiling": 6000, "band_step": 100, "employee_pct": 0.2, "employer_pct": 0.2,
     "min_age": 18, "max_age": 60, "foreign_covered": false
   }'::jsonb, 'PERKESO EIS Act 800 schedule (ceiling RM6,000 from 1 Oct 2024)', DATE '2026-12-05', 'system', NULL),
  ('pcb', DATE '2026-01-01', '{
     "brackets": [
       {"from": 0, "rate": 0}, {"from": 5000, "rate": 1}, {"from": 20000, "rate": 3}, {"from": 35000, "rate": 6},
       {"from": 50000, "rate": 11}, {"from": 70000, "rate": 19}, {"from": 100000, "rate": 25},
       {"from": 400000, "rate": 26}, {"from": 600000, "rate": 28}, {"from": 2000000, "rate": 30}
     ],
     "individual_relief": 9000, "spouse_relief": 4000, "child_relief": 2000,
     "disabled_relief": 7000, "disabled_spouse_relief": 6000,
     "epf_relief_max": 4000,
     "rebate_limit": 35000, "rebate_self": 400, "rebate_spouse": 400,
     "min_deduction": 10,
     "non_resident_rate": 30
   }'::jsonb, 'LHDN MTD computerised calculation (Kaedah Pengiraan Berkomputer), YA2026 resident rates', DATE '2026-12-05', 'system', 'Budget 2027 proposes new rates and a RM12,000 individual relief from YA2027: add a 2027 version once LHDN publishes the 2027 specification.'),
  ('overtime', DATE '2023-01-01', '{
     "normal_day": 1.5, "rest_day": 2, "public_holiday": 3,
     "rest_day_within_hours": 1, "public_holiday_within_hours": 2,
     "monthly_divisor_days": 26,
     "ot_starts_after_daily_hours": true
   }'::jsonb, 'Employment Act 1955 s.60, s.60A, s.60D', DATE '2026-12-05', 'system', NULL)
) AS v(kind, effective_from, data, source, reviewed_on, approved_by, note)
WHERE NOT EXISTS (SELECT 1 FROM statutory_tables);

-- ---------- payroll ----------
CREATE TABLE IF NOT EXISTS payroll_runs (
  id           SERIAL PRIMARY KEY,
  period       TEXT NOT NULL,          -- YYYY-MM
  pay_date     DATE,
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'locked')),
  note         TEXT,
  created_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by  TEXT,
  approved_at  TIMESTAMPTZ,
  locked_by    TEXT,
  locked_at    TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS payroll_runs_period_uniq ON payroll_runs (period);

CREATE TABLE IF NOT EXISTS payslips (
  id           SERIAL PRIMARY KEY,
  run_id       INTEGER NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
  employee_id  INTEGER NOT NULL REFERENCES employees(id),
  snapshot     JSONB NOT NULL,         -- employee details as at this payroll
  lines        JSONB NOT NULL,         -- [{code, label, type: earning|deduction, amount, epf, socso, eis, pcb, auto, detail}]
  overrides    JSONB NOT NULL DEFAULT '{}',  -- manual statutory amounts {epf_ee: 123, ...}
  gross        NUMERIC(12,2) NOT NULL DEFAULT 0,
  epf_wage     NUMERIC(12,2) NOT NULL DEFAULT 0,
  socso_wage   NUMERIC(12,2) NOT NULL DEFAULT 0,
  epf_ee       NUMERIC(12,2) NOT NULL DEFAULT 0,
  epf_er       NUMERIC(12,2) NOT NULL DEFAULT 0,
  socso_ee     NUMERIC(12,2) NOT NULL DEFAULT 0,
  socso_er     NUMERIC(12,2) NOT NULL DEFAULT 0,
  socso_24h_ee NUMERIC(12,2) NOT NULL DEFAULT 0,
  eis_ee       NUMERIC(12,2) NOT NULL DEFAULT 0,
  eis_er       NUMERIC(12,2) NOT NULL DEFAULT 0,
  pcb          NUMERIC(12,2) NOT NULL DEFAULT 0,
  zakat        NUMERIC(12,2) NOT NULL DEFAULT 0,
  other_deductions NUMERIC(12,2) NOT NULL DEFAULT 0,
  net          NUMERIC(12,2) NOT NULL DEFAULT 0,
  employer_cost NUMERIC(12,2) NOT NULL DEFAULT 0,
  calc         JSONB,                  -- how the statutory amounts were worked out
  checks       JSONB NOT NULL DEFAULT '[]',
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS payslips_run_emp_uniq ON payslips (run_id, employee_id);

INSERT INTO settings (key, value) VALUES
  ('min_wage_monthly', '1700'), ('min_wage_hourly', '8.72'), ('max_ot_hours_month', '104'), ('late_grace_mins', '5')
ON CONFLICT (key) DO NOTHING;
