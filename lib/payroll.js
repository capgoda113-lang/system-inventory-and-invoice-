// Malaysian payroll calculations. All rates come from the versioned statutory tables
// (statutory_tables), never from constants here, so they can be updated when the law changes.
const { round2 } = require("./core");

const ceilRinggit = (n) => (n <= 0 ? 0 : Math.ceil(round2(n) - 1e-9));
const to5sen = (n) => Math.round(Math.round(n * 1000) / 50) * 0.05; // nearest 5 sen
const round5 = (n) => round2(to5sen(n));
const up5sen = (n) => round2(Math.ceil(round2(n) * 20 - 1e-9) / 20);

/** Age in completed years on a date (YYYY-MM-DD strings). */
function ageOn(dob, date) {
  if (!dob) return null;
  const [y, m, d] = dob.split("-").map(Number);
  const [Y, M, D] = date.split("-").map(Number);
  return Y - y - (M < m || (M === m && D < d) ? 1 : 0);
}

/** Load the version of each statutory table in force on a date. */
async function tablesOn(db, date) {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (kind) kind, id, effective_from, data FROM statutory_tables
     WHERE effective_from <= $1 ORDER BY kind, effective_from DESC, id DESC`,
    [date]
  );
  const out = {};
  for (const r of rows) out[r.kind] = { ...r.data, _id: r.id, _from: r.effective_from };
  return out;
}

// ---------- EPF (KWSP) ----------

function epfCategory(emp, age) {
  if (emp.citizenship === "foreign") return "foreign";
  const sixty = age != null && age >= 60;
  if (emp.citizenship === "pr") return sixty ? "pr_60_plus" : "pr_under_60";
  return sixty ? "citizen_60_plus" : "citizen_under_60";
}

/** EPF on the month's EPF wages, by the Third Schedule bands (or a straight % where not banded). */
function epf(wage, emp, age, table) {
  const category = epfCategory(emp, age);
  const c = table.categories[category];
  if (!c || wage <= 0) return { category, ee: 0, er: 0, basis: 0 };
  let basis = wage;
  if (c.banded && wage <= 10) return { category, ee: 0, er: 0, basis: 0 };
  if (c.banded) {
    const band = (table.bands || []).find((b) => wage <= b.up_to);
    if (band) basis = Math.ceil(round2(wage) / band.step - 1e-9) * band.step;
  }
  const erPct = wage > 5000 ? c.employer_pct_above_5000 ?? c.employer_pct : c.employer_pct;
  let ee = ceilRinggit((basis * c.employee_pct) / 100);
  if (emp.epf_extra_pct > 0) ee += ceilRinggit((wage * emp.epf_extra_pct) / 100);
  return { category, ee, er: ceilRinggit((basis * erPct) / 100), basis };
}

// ---------- SOCSO (PERKESO) and EIS: RM100 bands up to the ceiling, mid-point x rate ----------

function bandMid(wage, ceiling, step) {
  const w = Math.min(wage, ceiling);
  const lower = Math.floor((round2(w) - 0.01) / step) * step;
  return lower + step / 2;
}

function socso(wage, emp, age, date, table) {
  if (wage <= 0) return { category: null, ee: 0, er: 0, lindung: 0, basis: 0 };
  const category = emp.citizenship === "foreign" ? "foreign" : age != null && age >= (table.second_category_age || 60) ? "second" : "first";
  const c = table.categories[category];
  const basis = bandMid(wage, table.ceiling, table.band_step || 100);
  let lindung = 0;
  const l = table.lindung_24h;
  if (l && date >= l.from && category !== "second" && (emp.socso_24h || emp.citizenship === "foreign")) lindung = round5((basis * l.employee_pct) / 100);
  return { category, ee: round5((basis * c.employee_pct) / 100), er: round5((basis * c.employer_pct) / 100), lindung, basis };
}

function eis(wage, emp, age, table) {
  const eligible =
    wage > 0 && !emp.eis_exempt && (table.foreign_covered || emp.citizenship !== "foreign") &&
    (age == null || (age >= (table.min_age ?? 18) && age < (table.max_age ?? 60)));
  if (!eligible) return { ee: 0, er: 0, basis: 0 };
  const basis = bandMid(wage, table.ceiling, table.band_step || 100);
  return { ee: round5((basis * table.employee_pct) / 100), er: round5((basis * table.employer_pct) / 100), basis };
}

// ---------- PCB / MTD (LHDN computerised calculation) ----------

function taxOn(P, t) {
  if (P <= 0) return 0;
  let tax = 0;
  const br = t.brackets;
  for (let i = 0; i < br.length; i++) {
    const from = br[i].from;
    const to = i + 1 < br.length ? br[i + 1].from : Infinity;
    if (P > from) tax += ((Math.min(P, to) - from) * br[i].rate) / 100;
  }
  return tax;
}

function yearlyTax(P, emp, t) {
  let tax = taxOn(P, t);
  if (P <= t.rebate_limit) tax -= t.rebate_self + (emp.tax_marital === "married_spouse_not_working" ? t.rebate_spouse : 0);
  return Math.max(0, tax);
}

/**
 * month: 1-12. prior: {y, k, x, z} = this year's normal+additional pay, EPF, PCB and zakat before this month
 * (including the previous employer, TP3). y1 = this month's normal remuneration, k1 = its employee EPF;
 * yt/kt = additional remuneration (bonus, arrears...) and its EPF.
 */
function pcb({ month, prior, y1, k1, yt = 0, kt = 0, zakat = 0 }, emp, t) {
  if (y1 + yt <= 0) return { amount: 0, detail: "No taxable pay" };
  if (emp.tax_resident === false) {
    const amount = up5sen(((y1 + yt) * t.non_resident_rate) / 100);
    return { amount, detail: `Non-resident: ${t.non_resident_rate}% of RM${round2(y1 + yt)}` };
  }
  const n = 12 - month;
  const cap = t.epf_relief_max;
  const K = Math.min(prior.k, cap);
  const K1 = Math.min(k1, Math.max(0, (cap - K) / (n + 1)));
  const K2 = n > 0 ? Math.min(K1, Math.max(0, (cap - K - K1) / n)) : 0;
  const D = t.individual_relief;
  const S = emp.tax_marital === "married_spouse_not_working" ? t.spouse_relief : 0;
  const DU = emp.tax_disabled ? t.disabled_relief : 0;
  const SU = emp.tax_spouse_disabled && emp.tax_marital === "married_spouse_not_working" ? t.disabled_spouse_relief : 0;
  const QC = (Number(emp.tax_children) || 0) * t.child_relief;
  const LP = Number(emp.tax_extra_relief) || 0;
  const reliefs = D + S + DU + SU + QC + LP;
  const P = prior.y - K + (y1 - K1) + (y1 - K2) * n - reliefs;
  const T = yearlyTax(P, emp, t);
  let normal = Math.max(0, (T - (prior.z + prior.x)) / (n + 1));
  let additional = 0;
  if (yt > 0) {
    const Kt = Math.min(kt, Math.max(0, cap - K - K1 - K2 * n));
    const P2 = P + yt - Kt;
    additional = Math.max(0, yearlyTax(P2, emp, t) - T);
  }
  let amount = up5sen(normal) + up5sen(additional) - zakat;
  if (amount < t.min_deduction) amount = 0;
  return {
    amount: round2(Math.max(0, amount)),
    normal: up5sen(normal),
    additional: up5sen(additional),
    detail: `Projected yearly chargeable income RM${round2(Math.max(0, P))} (reliefs RM${reliefs}), yearly tax RM${round2(T)}, ${n} month(s) left`,
  };
}

// ---------- pay rates & overtime ----------

/** Ordinary daily and hourly rates (Employment Act s.60I). */
function rates(emp, ot) {
  const hours = Number(emp.normal_hours_per_day) || 8;
  let daily;
  if (emp.pay_basis === "monthly") daily = emp.basic_pay / (ot.monthly_divisor_days || 26);
  else if (emp.pay_basis === "daily") daily = emp.basic_pay;
  else daily = emp.basic_pay * hours;
  return { daily, hourly: emp.pay_basis === "hourly" ? emp.basic_pay : daily / hours };
}

/** Extra pay for one approved attendance record. */
function overtimePay(rec, emp, ot) {
  const { daily, hourly } = rates(emp, ot);
  const hours = Number(emp.normal_hours_per_day) || 8;
  const worked = Number(rec.worked_hours) || 0;
  if (rec.day_type === "rest_day") {
    const within = Math.min(worked, hours);
    const dayPart = within <= 0 ? 0 : within <= hours / 2 ? 0.5 : 1;
    const beyond = Math.max(0, worked - hours);
    return { pay: daily * dayPart * ot.rest_day_within_hours + beyond * hourly * ot.rest_day, ot_hours: beyond, days: dayPart };
  }
  if (rec.day_type === "public_holiday") {
    const within = Math.min(worked, hours);
    const beyond = Math.max(0, worked - hours);
    return { pay: (within > 0 ? daily * ot.public_holiday_within_hours : 0) + beyond * hourly * ot.public_holiday, ot_hours: beyond, days: within > 0 ? 1 : 0 };
  }
  const h = Number(rec.ot_hours) || 0;
  return { pay: h * hourly * ot.normal_day, ot_hours: h, days: 0 };
}

// What each kind of pay line counts towards. `additional` = LHDN "additional remuneration" for PCB.
const LINE_TYPES = {
  basic:          { label: "Basic pay",            type: "earning",   epf: true,  socso: true,  eis: true,  pcb: true },
  unpaid_leave:   { label: "Unpaid leave",         type: "earning",   epf: true,  socso: true,  eis: true,  pcb: true },
  overtime:       { label: "Overtime",             type: "earning",   epf: false, socso: true,  eis: true,  pcb: true },
  rest_day:       { label: "Rest day work",        type: "earning",   epf: false, socso: true,  eis: true,  pcb: true },
  public_holiday: { label: "Public holiday work",  type: "earning",   epf: false, socso: true,  eis: true,  pcb: true },
  allowance:      { label: "Allowance",            type: "earning",   epf: true,  socso: true,  eis: true,  pcb: true },
  travel_allowance: { label: "Travel allowance",   type: "earning",   epf: false, socso: false, eis: false, pcb: true },
  commission:     { label: "Commission",           type: "earning",   epf: true,  socso: true,  eis: true,  pcb: true },
  service_charge: { label: "Service charge",       type: "earning",   epf: false, socso: true,  eis: true,  pcb: true },
  incentive:      { label: "Incentive",            type: "earning",   epf: true,  socso: true,  eis: true,  pcb: true },
  bonus:          { label: "Bonus",                type: "earning",   epf: true,  socso: false, eis: false, pcb: true, additional: true },
  arrears:        { label: "Arrears / back pay",   type: "earning",   epf: true,  socso: true,  eis: true,  pcb: true, additional: true },
  leave_pay:      { label: "Paid leave / other pay", type: "earning", epf: true,  socso: true,  eis: true,  pcb: true },
  advance:        { label: "Advance recovery",     type: "deduction" },
  loan:           { label: "Staff loan recovery",  type: "deduction" },
  deduction:      { label: "Other deduction",      type: "deduction" },
};

/**
 * Work out a payslip from its lines. ctx: {date (pay period end), month, prior, overrides, tables}.
 * Returns the totals and a plain-language explanation for each statutory amount.
 */
function computePayslip(emp, lines, ctx) {
  const { tables, overrides = {} } = ctx;
  const age = ageOn(emp.dob, ctx.date);
  let gross = 0, epfWage = 0, socsoWage = 0, eisWage = 0, y1 = 0, yt = 0, epfAdditional = 0, other = 0;
  for (const l of lines) {
    const amt = Number(l.amount) || 0;
    const t = LINE_TYPES[l.code] || {};
    if ((l.type || t.type) === "deduction") {
      other += amt;
      continue;
    }
    gross += amt;
    const flag = (k) => (l[k] !== undefined ? !!l[k] : !!t[k]);
    if (flag("epf")) epfWage += amt;
    if (flag("socso")) socsoWage += amt;
    if (flag("eis")) eisWage += amt;
    if (flag("pcb")) {
      if (flag("additional")) {
        yt += amt;
        if (flag("epf")) epfAdditional += amt;
      } else y1 += amt;
    }
  }
  const e = epf(epfWage, emp, age, tables.epf);
  const s = socso(socsoWage, emp, age, ctx.date, tables.socso);
  const i = eis(eisWage, emp, age, tables.eis);
  // Split the employee EPF between normal and additional pay for the PCB relief.
  const kt = epfWage > 0 ? (e.ee * epfAdditional) / epfWage : 0;
  const zakat = Number(emp.tax_zakat_monthly) || 0;
  const p = pcb({ month: ctx.month, prior: ctx.prior, y1, k1: e.ee - kt, yt, kt, zakat }, emp, tables.pcb);
  const pick = (key, v) => (overrides[key] != null && overrides[key] !== "" ? round2(Number(overrides[key])) : round2(v));
  const out = {
    gross: round2(gross),
    epf_wage: round2(epfWage),
    socso_wage: round2(socsoWage),
    epf_ee: pick("epf_ee", e.ee),
    epf_er: pick("epf_er", e.er),
    socso_ee: pick("socso_ee", s.ee),
    socso_er: pick("socso_er", s.er),
    socso_24h_ee: pick("socso_24h_ee", s.lindung),
    eis_ee: pick("eis_ee", i.ee),
    eis_er: pick("eis_er", i.er),
    pcb: pick("pcb", p.amount),
    zakat: round2(zakat),
    other_deductions: round2(other),
  };
  out.net = round2(out.gross - out.epf_ee - out.socso_ee - out.socso_24h_ee - out.eis_ee - out.pcb - out.zakat - out.other_deductions);
  out.employer_cost = round2(out.gross + out.epf_er + out.socso_er + out.eis_er);
  out.calc = {
    age,
    epf: `${e.category.replace(/_/g, " ")}: EPF wages RM${round2(epfWage)}${e.basis && e.basis !== epfWage ? `, table band up to RM${e.basis}` : ""}`,
    socso: s.category ? `${s.category} category: SOCSO wages RM${round2(socsoWage)}, band mid-point RM${s.basis}` + (s.lindung ? `, 24-hour protection ${tables.socso.lindung_24h.employee_pct}%` : "") : "No SOCSO wages",
    eis: i.basis ? `EIS wages RM${round2(eisWage)}, band mid-point RM${i.basis}` : "Not covered (age, foreign worker or exempt)",
    pcb: p.detail,
    pcb_y1: round2(y1),
    pcb_yt: round2(yt),
    pcb_normal: p.normal ?? null,
    pcb_additional: p.additional ?? null,
    tables: Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v._from])),
    overridden: Object.keys(overrides).filter((k) => overrides[k] != null && overrides[k] !== ""),
  };
  return out;
}

module.exports = { ageOn, tablesOn, epf, socso, eis, pcb, taxOn, rates, overtimePay, computePayslip, LINE_TYPES, round5, up5sen };
