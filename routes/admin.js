// Users, settings, audit log, owner dashboard and reports.
const express = require("express");
const bcrypt = require("bcryptjs");
const { pool } = require("../db");
const { HttpError, text, parseDate, round2, ROLES, can, requirePerm, audit, getSettings, idParam } = require("../lib/core");
const { WASTE_REASONS } = require("../lib/stock");
const { supplierScores } = require("./purchasing");

const router = express.Router();
const EXPIRY_WARNING_DAYS = Number(process.env.EXPIRY_WARNING_DAYS) || 14;

// ---------- users ----------

router.get("/users", requirePerm("users.manage"), async (req, res) => {
  const { rows } = await pool.query("SELECT id, username, full_name, role, active, created_at, last_login_at FROM users ORDER BY active DESC, username");
  res.json(rows);
});

router.post("/users", requirePerm("users.manage"), async (req, res) => {
  const username = text(req.body?.username).toLowerCase();
  const password = req.body?.password;
  const role = ROLES[req.body?.role] ? req.body.role : "staff";
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
    throw new HttpError(400, "Username must be 3-32 letters, numbers, dots, dashes or underscores");
  }
  if (typeof password !== "string" || password.length < 6) {
    throw new HttpError(400, "Password must be at least 6 characters");
  }
  try {
    const { rows } = await pool.query(
      "INSERT INTO users (username, password_hash, role, full_name) VALUES ($1, $2, $3, $4) RETURNING id, username, full_name, role, active, created_at",
      [username, await bcrypt.hash(password, 10), role, text(req.body?.full_name) || null]
    );
    await audit(null, req.user, "user.create", "user", rows[0].id, { username, role });
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === "23505") throw new HttpError(409, "That username is taken");
    throw err;
  }
});

// Change role, name, active flag or reset password.
router.put("/users/:id", requirePerm("users.manage"), async (req, res) => {
  const id = idParam(req.params.id);
  const b = req.body || {};
  const { rows: found } = await pool.query("SELECT id, username, role, active, full_name FROM users WHERE id = $1", [id]);
  if (!found.length) throw new HttpError(404, "User not found");
  const before = found[0];
  const next = { role: before.role, active: before.active, full_name: before.full_name };
  if (b.role !== undefined) {
    if (!ROLES[b.role]) throw new HttpError(400, "Unknown role");
    next.role = b.role;
  }
  if (b.active !== undefined) next.active = !!b.active;
  if (b.full_name !== undefined) next.full_name = text(b.full_name) || null;
  if (id === req.user.sub && (next.role !== "admin" || !next.active)) {
    throw new HttpError(400, "You cannot remove your own admin access");
  }
  await pool.query("UPDATE users SET role = $1, active = $2, full_name = $3 WHERE id = $4", [next.role, next.active, next.full_name, id]);
  if (b.password) {
    if (typeof b.password !== "string" || b.password.length < 6) throw new HttpError(400, "Password must be at least 6 characters");
    await pool.query("UPDATE users SET password_hash = $1 WHERE id = $2", [await bcrypt.hash(b.password, 10), id]);
  }
  await audit(null, req.user, "user.update", "user", id, {
    username: before.username,
    role: next.role !== before.role ? { from: before.role, to: next.role } : undefined,
    active: next.active !== before.active ? next.active : undefined,
    password_reset: b.password ? true : undefined,
  });
  res.json({ id, username: before.username, ...next });
});

router.delete("/users/:id", requirePerm("users.manage"), async (req, res) => {
  const id = idParam(req.params.id);
  if (id === req.user.sub) throw new HttpError(400, "You cannot delete your own account");
  const { rows } = await pool.query("DELETE FROM users WHERE id = $1 RETURNING username", [id]);
  if (!rows.length) throw new HttpError(404, "User not found");
  await audit(null, req.user, "user.delete", "user", id, { username: rows[0].username });
  res.status(204).end();
});

router.get("/meta/roles", (req, res) => res.json(ROLES));

// ---------- settings ----------

router.get("/settings", async (req, res) => {
  res.json(await getSettings());
});

const EDITABLE = {
  company_name: (v) => text(v) || "Cheevit Cheeva",
  count_variance_value_limit: (v) => Math.max(0, Number(v) || 0),
  po_approval_limit: (v) => Math.max(0, Number(v) || 0),
  sales_tax_pct: (v) => Math.max(0, Number(v) || 0),
  service_charge_pct: (v) => Math.max(0, Number(v) || 0),
  service_charge_dine_in_only: (v) => v !== false && v !== "false",
  cash_rounding: (v) => v !== false && v !== "false",
  discount_limit_pct: (v) => Math.max(0, Number(v) || 0),
  target_food_cost_pct: (v) => Math.min(100, Math.max(1, Number(v) || 30)),
  receipt_footer: (v) => text(v),
  grn_price_variance_pct: (v) => Math.max(0, Number(v) || 0),
  invoice_price_variance_pct: (v) => Math.max(0, Number(v) || 0),
  expense_categories: (v) => (Array.isArray(v) ? v.map(text).filter(Boolean) : undefined),
  departments: (v) => (Array.isArray(v) ? v.map(text).filter(Boolean) : undefined),
};

router.put("/settings", requirePerm("settings.edit"), async (req, res) => {
  const b = req.body || {};
  const before = await getSettings();
  for (const [key, clean] of Object.entries(EDITABLE)) {
    if (b[key] === undefined) continue;
    const value = clean(b[key]);
    if (value === undefined) continue;
    await pool.query(
      `INSERT INTO settings (key, value, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [key, JSON.stringify(value), req.user.username]
    );
    if (JSON.stringify(before[key]) !== JSON.stringify(value)) {
      await audit(null, req.user, "settings.update", "setting", key, { from: before[key], to: value });
    }
  }
  res.json(await getSettings());
});

// ---------- audit ----------

router.get("/audit", requirePerm("audit.view"), async (req, res) => {
  const params = [Math.min(Number(req.query.limit) || 200, 1000)];
  const where = [];
  if (req.query.entity) {
    params.push(String(req.query.entity));
    where.push(`entity = $${params.length}`);
  }
  if (req.query.entity_id) {
    params.push(String(req.query.entity_id));
    where.push(`entity_id = $${params.length}`);
  }
  if (req.query.username) {
    params.push(String(req.query.username).toLowerCase());
    where.push(`username = $${params.length}`);
  }
  const { rows } = await pool.query(
    `SELECT * FROM audit_log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY at DESC, id DESC LIMIT $1`,
    params
  );
  res.json(rows);
});

// ---------- dashboard ----------

router.get("/dashboard", requirePerm("dashboard.view"), async (req, res) => {
  const one = async (sql, params = []) => (await pool.query(sql, params)).rows[0];
  const stock = await one(
    `SELECT COALESCE(sum(qty * avg_cost), 0)::numeric(14,2) AS stock_value,
            count(*) FILTER (WHERE qty = 0)::int AS out_of_stock,
            count(*) FILTER (WHERE qty > 0 AND qty <= min)::int AS low_stock,
            count(*) FILTER (WHERE avg_cost = 0)::int AS items_without_cost,
            COALESCE(sum(qty * avg_cost) FILTER (WHERE exp IS NOT NULL AND exp <= current_date + $1::int), 0)::numeric(14,2) AS near_expiry_value,
            count(*) FILTER (WHERE exp IS NOT NULL AND exp <= current_date + $1::int)::int AS near_expiry_items
     FROM items WHERE active`,
    [EXPIRY_WARNING_DAYS]
  );
  const waste = await one(
    `SELECT COALESCE(-sum(value), 0)::numeric(14,2) AS wastage_mtd, count(*)::int AS wastage_entries
     FROM stock_movements WHERE reason = ANY($1) AND created_at >= date_trunc('month', now())`,
    [WASTE_REASONS]
  );
  const { rows: topWaste } = await pool.query(
    `SELECT item_name, (-sum(value))::numeric(14,2) AS value, (-sum(change))::numeric(12,2) AS qty
     FROM stock_movements WHERE reason = ANY($1) AND created_at >= date_trunc('month', now())
     GROUP BY item_name ORDER BY 2 DESC NULLS LAST LIMIT 5`,
    [WASTE_REASONS]
  );
  const inv = await one(
    `WITH x AS (
       SELECT v.*, (CASE WHEN kind = 'credit_note' THEN -1 ELSE 1 END) AS sign,
              v.total - COALESCE((SELECT sum(amount) FROM payments p WHERE p.invoice_id = v.id), 0) AS bal
       FROM invoices v)
     SELECT
       count(*) FILTER (WHERE status = 'review')::int AS to_review,
       count(*) FILTER (WHERE status = 'pending_approval')::int AS to_approve,
       COALESCE(sum(sign * bal) FILTER (WHERE status = 'posted'), 0)::numeric(14,2) AS unpaid_total,
       count(*) FILTER (WHERE status = 'posted' AND sign > 0 AND bal > 0)::int AS unpaid_count,
       COALESCE(sum(bal) FILTER (WHERE status = 'posted' AND sign > 0 AND bal > 0 AND due_date < current_date), 0)::numeric(14,2) AS overdue_total,
       count(*) FILTER (WHERE status = 'posted' AND sign > 0 AND bal > 0 AND due_date < current_date)::int AS overdue_count,
       COALESCE(sum(bal) FILTER (WHERE status = 'posted' AND sign > 0 AND bal > 0 AND due_date BETWEEN current_date AND current_date + 7), 0)::numeric(14,2) AS due_7d,
       COALESCE(sum(sign * total) FILTER (WHERE status = 'posted' AND COALESCE(accounting_date, invoice_date) >= date_trunc('month', current_date)), 0)::numeric(14,2) AS expenses_mtd
     FROM x`
  );
  const { rows: byCat } = await pool.query(
    `SELECT COALESCE(category, 'Uncategorised') AS category,
            sum(CASE WHEN kind = 'credit_note' THEN -total ELSE total END)::numeric(14,2) AS total
     FROM invoices WHERE status = 'posted' AND COALESCE(accounting_date, invoice_date) >= date_trunc('month', current_date)
     GROUP BY 1 ORDER BY 2 DESC`
  );
  const counts = await one("SELECT count(*) FILTER (WHERE status = 'submitted')::int AS counts_to_approve, count(*) FILTER (WHERE status = 'open')::int AS counts_open FROM stock_counts");
  const sales = await one(
    `SELECT COALESCE(sum(subtotal - discount) FILTER (WHERE completed_at >= date_trunc('day', now())), 0)::numeric(14,2) AS sales_today,
            count(*) FILTER (WHERE completed_at >= date_trunc('day', now()))::int AS orders_today,
            COALESCE(sum(subtotal - discount) FILTER (WHERE completed_at >= date_trunc('month', now())), 0)::numeric(14,2) AS sales_mtd,
            COALESCE(sum(cost) FILTER (WHERE completed_at >= date_trunc('month', now())), 0)::numeric(14,2) AS cogs_mtd,
            (SELECT COALESCE(sum(amount), 0) FROM order_payments WHERE kind = 'refund' AND created_at >= date_trunc('month', now()))::numeric(14,2) AS refunds_mtd
     FROM orders WHERE status = 'completed'`
  );
  sales.net_sales_mtd = round2(sales.sales_mtd - sales.refunds_mtd);
  sales.food_cost_pct = sales.sales_mtd > 0 ? Math.round((sales.cogs_mtd / sales.sales_mtd) * 1000) / 10 : null;
  sales.gross_profit_mtd = round2(sales.net_sales_mtd - sales.cogs_mtd);
  const { rows: topItems } = await pool.query(
    `SELECT l.name, sum(l.qty)::numeric(10,0) AS qty, sum(l.line_total)::numeric(14,2) AS value FROM order_lines l JOIN orders o ON o.id = l.order_id
     WHERE o.status = 'completed' AND o.completed_at >= date_trunc('month', now()) GROUP BY l.name ORDER BY value DESC LIMIT 5`
  );
  const purchasing = await one(
    `SELECT (SELECT count(*)::int FROM purchase_orders WHERE status = 'submitted') AS pos_to_approve,
            (SELECT count(*)::int FROM purchase_orders WHERE status IN ('approved','sent','partial')) AS pos_open,
            (SELECT count(*)::int FROM purchase_orders WHERE status IN ('approved','sent','partial') AND expected_date < current_date) AS pos_late,
            (SELECT count(*)::int FROM goods_receipts WHERE status = 'pending_approval') AS deliveries_to_approve`
  );
  const { rows: monthly } = await pool.query(
    `SELECT to_char(m, 'YYYY-MM') AS month,
       COALESCE((SELECT sum(CASE WHEN kind = 'credit_note' THEN -total ELSE total END) FROM invoices
                 WHERE status = 'posted' AND date_trunc('month', COALESCE(accounting_date, invoice_date)) = m), 0)::numeric(14,2) AS expenses,
       COALESCE((SELECT -sum(value) FROM stock_movements WHERE reason = ANY($1) AND date_trunc('month', created_at) = m), 0)::numeric(14,2) AS wastage
     FROM generate_series(date_trunc('month', current_date) - interval '5 months', date_trunc('month', current_date), interval '1 month') m
     ORDER BY m`,
    [WASTE_REASONS]
  );
  res.json({ ...stock, ...waste, ...inv, ...counts, ...purchasing, ...sales, top_items: topItems, top_waste: topWaste, expenses_by_category: byCat, monthly, expiry_warning_days: EXPIRY_WARNING_DAYS });
});

// ---------- reports ----------

function range(q) {
  const today = new Date().toISOString().slice(0, 10);
  const from = parseDate(q.from ? String(q.from) : undefined) || `${today.slice(0, 7)}-01`;
  const to = parseDate(q.to ? String(q.to) : undefined) || today;
  return { from, to };
}

// Each report returns { title, columns: [[key, label, type]], rows, totals? }.
const REPORTS = {
  stock_on_hand: {
    title: "Stock on hand & valuation",
    perm: "costs.view",
    async run() {
      const { rows } = await pool.query(
        `SELECT i.cat, i.name, i.sku, i.location, i.qty, i.unit, i.batch, i.exp, i.avg_cost,
                round(i.qty * i.avg_cost, 2) AS value, s.name AS supplier
         FROM items i LEFT JOIN suppliers s ON s.id = i.supplier_id WHERE i.active ORDER BY i.cat, i.name`
      );
      return {
        columns: [["cat", "Category"], ["name", "Item"], ["sku", "SKU"], ["location", "Location"], ["qty", "Qty", "num"], ["unit", "Unit"],
          ["batch", "Batch"], ["exp", "Expiry", "date"], ["avg_cost", "Avg cost", "money4"], ["value", "Value", "money"], ["supplier", "Supplier"]],
        rows,
        totals: { value: round2(rows.reduce((s, r) => s + r.value, 0)) },
      };
    },
  },
  valuation_by_category: {
    title: "Inventory valuation by category",
    perm: "costs.view",
    async run() {
      const { rows } = await pool.query(
        `SELECT cat, count(*)::int AS items, round(sum(qty * avg_cost), 2) AS value FROM items WHERE active GROUP BY cat ORDER BY value DESC`
      );
      return { columns: [["cat", "Category"], ["items", "Items", "num"], ["value", "Value", "money"]], rows, totals: { value: round2(rows.reduce((s, r) => s + r.value, 0)) } };
    },
  },
  movements: {
    title: "Stock movement ledger",
    dated: true,
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT created_at, item_name, reason, change, qty_after, unit_cost, value, department, note, username
         FROM stock_movements WHERE created_at >= $1::date AND created_at < $2::date + 1 ORDER BY created_at, id`,
        [from, to]
      );
      return {
        columns: [["created_at", "When", "datetime"], ["item_name", "Item"], ["reason", "Type"], ["change", "Change", "num"], ["qty_after", "After", "num"],
          ["unit_cost", "Unit cost", "money4"], ["value", "Value", "money"], ["department", "Dept"], ["note", "Note"], ["username", "By"]],
        rows,
      };
    },
  },
  low_stock: {
    title: "Low / out of stock & reorder suggestions",
    async run() {
      const { rows } = await pool.query(
        `WITH use AS (
           SELECT item_id, -sum(change) / 30.0 AS daily FROM stock_movements
           WHERE change < 0 AND reason NOT IN ('correction', 'count') AND created_at >= now() - interval '30 days' GROUP BY item_id)
         SELECT i.cat, i.name, i.qty, i.unit, i.min, round(COALESCE(u.daily, 0), 2) AS daily_use,
                CASE WHEN COALESCE(u.daily, 0) > 0 THEN round(i.qty / u.daily, 1) END AS days_left,
                GREATEST(COALESCE(i.reorder_qty, 0), COALESCE(i.max_qty, i.min * 2) - i.qty, i.min - i.qty + 1)::numeric(12,2) AS suggested_order,
                s.name AS supplier
         FROM items i LEFT JOIN use u ON u.item_id = i.id LEFT JOIN suppliers s ON s.id = i.supplier_id
         WHERE i.active AND (i.qty <= i.min OR (u.daily > 0 AND i.qty / u.daily <= COALESCE(i.lead_time_days, 3)))
         ORDER BY i.qty = 0 DESC, days_left NULLS LAST, i.cat, i.name`
      );
      return {
        columns: [["cat", "Category"], ["name", "Item"], ["qty", "Qty", "num"], ["unit", "Unit"], ["min", "Min", "num"], ["daily_use", "Avg daily use", "num"],
          ["days_left", "Days left", "num"], ["suggested_order", "Suggested order", "num"], ["supplier", "Supplier"]],
        rows,
      };
    },
  },
  expiry: {
    title: "Expiry & near-expiry",
    async run() {
      const { rows } = await pool.query(
        `SELECT cat, name, batch, exp, (exp - current_date) AS days, qty, unit, round(qty * avg_cost, 2) AS value_at_risk,
                CASE WHEN exp < current_date THEN 'Remove / write off' WHEN exp - current_date <= 3 THEN 'Use first today'
                     ELSE 'Use first (FEFO)' END AS action
         FROM items WHERE active AND exp IS NOT NULL AND exp <= current_date + $1::int AND qty > 0 ORDER BY exp`,
        [Math.max(EXPIRY_WARNING_DAYS, 30)]
      );
      return {
        columns: [["cat", "Category"], ["name", "Item"], ["batch", "Batch"], ["exp", "Expiry", "date"], ["days", "Days", "num"], ["qty", "Qty", "num"],
          ["unit", "Unit"], ["value_at_risk", "Value at risk", "money"], ["action", "Action"]],
        rows,
        totals: { value_at_risk: round2(rows.reduce((s, r) => s + r.value_at_risk, 0)) },
      };
    },
  },
  wastage: {
    title: "Wastage by item & reason",
    dated: true,
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT item_name, reason, (-sum(change))::numeric(12,2) AS qty, (-sum(value))::numeric(14,2) AS value, count(*)::int AS entries,
                string_agg(DISTINCT username, ', ') AS staff
         FROM stock_movements WHERE reason = ANY($3) AND created_at >= $1::date AND created_at < $2::date + 1
         GROUP BY item_name, reason ORDER BY value DESC NULLS LAST`,
        [from, to, WASTE_REASONS]
      );
      return {
        columns: [["item_name", "Item"], ["reason", "Reason"], ["qty", "Qty", "num"], ["value", "Value", "money"], ["entries", "Entries", "num"], ["staff", "Recorded by"]],
        rows,
        totals: { value: round2(rows.reduce((s, r) => s + (r.value || 0), 0)) },
      };
    },
  },
  count_variance: {
    title: "Stock take variance",
    dated: true,
    perm: "counts.enter",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT c.name AS count_name, c.status, c.created_at, l.item_name, l.expected, l.counted, (l.counted - l.expected)::numeric(12,2) AS variance,
                round((l.counted - l.expected) * l.unit_cost, 2) AS variance_value, l.reason, l.counted_by, c.approved_by
         FROM stock_count_lines l JOIN stock_counts c ON c.id = l.count_id
         WHERE c.created_at >= $1::date AND c.created_at < $2::date + 1 AND l.counted IS NOT NULL AND l.counted <> l.expected
         ORDER BY c.created_at DESC, abs((l.counted - l.expected) * l.unit_cost) DESC`,
        [from, to]
      );
      return {
        columns: [["count_name", "Count"], ["status", "Status"], ["item_name", "Item"], ["expected", "Expected", "num"], ["counted", "Counted", "num"],
          ["variance", "Variance", "num"], ["variance_value", "Value", "money"], ["reason", "Reason"], ["counted_by", "Counted by"], ["approved_by", "Approved by"]],
        rows,
        totals: { variance_value: round2(rows.reduce((s, r) => s + (r.variance_value || 0), 0)) },
      };
    },
  },
  price_history: {
    title: "Purchase & price history",
    dated: true,
    perm: "costs.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT * FROM (
           SELECT v.invoice_date, v.supplier_name, v.invoice_no, COALESCE(i.name, l.description) AS item, l.qty, l.unit, l.unit_price, l.line_total
           FROM invoice_lines l JOIN invoices v ON v.id = l.invoice_id LEFT JOIN items i ON i.id = l.item_id
           WHERE v.status = 'posted' AND v.invoice_date BETWEEN $1 AND $2
           UNION ALL
           SELECT g.received_date, s.name, g.grn_no, COALESCE(i.name, l.description), l.received_qty, NULL, l.unit_price, round(l.received_qty * l.unit_price, 2)
           FROM goods_receipt_lines l JOIN goods_receipts g ON g.id = l.grn_id LEFT JOIN suppliers s ON s.id = g.supplier_id
             LEFT JOIN items i ON i.id = l.item_id
           WHERE g.status = 'posted' AND l.received_qty > 0 AND g.received_date BETWEEN $1 AND $2
         ) x ORDER BY item, invoice_date`,
        [from, to]
      );
      return {
        columns: [["invoice_date", "Date", "date"], ["supplier_name", "Supplier"], ["invoice_no", "Invoice"], ["item", "Item"], ["qty", "Qty", "num"],
          ["unit", "Unit"], ["unit_price", "Unit price", "money4"], ["line_total", "Total", "money"]],
        rows,
      };
    },
  },
  invoice_register: {
    title: "Invoice register",
    dated: true,
    perm: "invoices.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT v.id, v.kind, v.status, v.invoice_date, v.supplier_name, v.invoice_no, v.category, v.due_date,
                CASE WHEN v.kind = 'credit_note' THEN -v.total ELSE v.total END AS total,
                COALESCE((SELECT sum(amount) FROM payments p WHERE p.invoice_id = v.id), 0) AS paid, v.approved_by
         FROM invoices v WHERE COALESCE(v.invoice_date, v.created_at::date) BETWEEN $1 AND $2 ORDER BY v.invoice_date, v.id`,
        [from, to]
      );
      return {
        columns: [["id", "#", "num"], ["kind", "Type"], ["status", "Status"], ["invoice_date", "Date", "date"], ["supplier_name", "Supplier"], ["invoice_no", "Invoice no"],
          ["category", "Category"], ["due_date", "Due", "date"], ["total", "Total", "money"], ["paid", "Paid", "money"], ["approved_by", "Approved by"]],
        rows,
        totals: { total: round2(rows.filter((r) => r.status === "posted").reduce((s, r) => s + r.total, 0)) },
      };
    },
  },
  expenses_by_category: {
    title: "Expenses by category",
    dated: true,
    perm: "reports.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT COALESCE(category, 'Uncategorised') AS category, count(*)::int AS invoices,
                sum(CASE WHEN kind = 'credit_note' THEN -total ELSE total END)::numeric(14,2) AS total,
                sum(CASE WHEN kind = 'credit_note' THEN -tax ELSE tax END)::numeric(14,2) AS tax
         FROM invoices WHERE status = 'posted' AND COALESCE(accounting_date, invoice_date) BETWEEN $1 AND $2
         GROUP BY 1 ORDER BY total DESC`,
        [from, to]
      );
      return {
        columns: [["category", "Category"], ["invoices", "Invoices", "num"], ["tax", "Tax", "money"], ["total", "Total", "money"]],
        rows,
        totals: { total: round2(rows.reduce((s, r) => s + r.total, 0)), tax: round2(rows.reduce((s, r) => s + r.tax, 0)) },
      };
    },
  },
  monthly_expenses: {
    title: "Monthly expense summary",
    perm: "reports.view",
    async run() {
      const { rows } = await pool.query(
        `SELECT to_char(date_trunc('month', COALESCE(accounting_date, invoice_date)), 'YYYY-MM') AS month, count(*)::int AS invoices,
                sum(CASE WHEN kind = 'credit_note' THEN -total ELSE total END)::numeric(14,2) AS total
         FROM invoices WHERE status = 'posted' AND COALESCE(accounting_date, invoice_date) IS NOT NULL
         GROUP BY 1 ORDER BY 1 DESC LIMIT 24`
      );
      return { columns: [["month", "Month"], ["invoices", "Invoices", "num"], ["total", "Total", "money"]], rows };
    },
  },
  supplier_spend: {
    title: "Supplier spend",
    dated: true,
    perm: "reports.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT COALESCE(supplier_name, 'Unknown') AS supplier, count(*)::int AS invoices,
                sum(CASE WHEN kind = 'credit_note' THEN -total ELSE total END)::numeric(14,2) AS total
         FROM invoices WHERE status = 'posted' AND COALESCE(accounting_date, invoice_date) BETWEEN $1 AND $2
         GROUP BY 1 ORDER BY total DESC`,
        [from, to]
      );
      const grand = rows.reduce((s, r) => s + r.total, 0);
      rows.forEach((r) => (r.share = grand ? Math.round((r.total / grand) * 1000) / 10 : 0));
      return {
        columns: [["supplier", "Supplier"], ["invoices", "Invoices", "num"], ["total", "Spend", "money"], ["share", "Share %", "num"]],
        rows,
        totals: { total: round2(grand) },
      };
    },
  },
  payables_ageing: {
    title: "Outstanding payables & ageing",
    perm: "invoices.view",
    async run() {
      const { rows } = await pool.query(
        `WITH x AS (
           SELECT v.id, v.supplier_name, v.invoice_no, v.invoice_date, v.due_date,
                  v.total - COALESCE((SELECT sum(amount) FROM payments p WHERE p.invoice_id = v.id), 0) AS balance
           FROM invoices v WHERE v.status = 'posted' AND v.kind <> 'credit_note')
         SELECT id, supplier_name, invoice_no, invoice_date, due_date, balance::numeric(14,2),
                CASE WHEN due_date IS NULL OR due_date >= current_date THEN 'Not due'
                     WHEN current_date - due_date <= 30 THEN '1–30 days'
                     WHEN current_date - due_date <= 60 THEN '31–60 days'
                     WHEN current_date - due_date <= 90 THEN '61–90 days' ELSE '90+ days' END AS bucket,
                GREATEST(current_date - due_date, 0) AS days_overdue
         FROM x WHERE balance > 0 ORDER BY due_date NULLS LAST`
      );
      return {
        columns: [["id", "#", "num"], ["supplier_name", "Supplier"], ["invoice_no", "Invoice"], ["invoice_date", "Date", "date"], ["due_date", "Due", "date"],
          ["days_overdue", "Days overdue", "num"], ["bucket", "Ageing"], ["balance", "Balance", "money"]],
        rows,
        totals: { balance: round2(rows.reduce((s, r) => s + r.balance, 0)) },
      };
    },
  },
  payments: {
    title: "Payment history",
    dated: true,
    perm: "invoices.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT p.paid_on, v.supplier_name, v.invoice_no, p.method, p.reference, p.amount, p.created_by
         FROM payments p JOIN invoices v ON v.id = p.invoice_id WHERE p.paid_on BETWEEN $1 AND $2 ORDER BY p.paid_on, p.id`,
        [from, to]
      );
      return {
        columns: [["paid_on", "Date", "date"], ["supplier_name", "Supplier"], ["invoice_no", "Invoice"], ["method", "Method"], ["reference", "Reference"],
          ["amount", "Amount", "money"], ["created_by", "Recorded by"]],
        rows,
        totals: { amount: round2(rows.reduce((s, r) => s + r.amount, 0)) },
      };
    },
  },
  tax_summary: {
    title: "Tax summary (SST / service tax on purchases)",
    dated: true,
    perm: "reports.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT COALESCE(supplier_name, 'Unknown') AS supplier, count(*)::int AS invoices,
                sum(CASE WHEN kind = 'credit_note' THEN -subtotal ELSE subtotal END)::numeric(14,2) AS subtotal,
                sum(CASE WHEN kind = 'credit_note' THEN -tax ELSE tax END)::numeric(14,2) AS tax
         FROM invoices WHERE status = 'posted' AND COALESCE(accounting_date, invoice_date) BETWEEN $1 AND $2 AND tax <> 0
         GROUP BY 1 ORDER BY tax DESC`,
        [from, to]
      );
      return {
        columns: [["supplier", "Supplier"], ["invoices", "Invoices", "num"], ["subtotal", "Subtotal", "money"], ["tax", "Tax", "money"]],
        rows,
        totals: { tax: round2(rows.reduce((s, r) => s + r.tax, 0)) },
      };
    },
  },
  exceptions: {
    title: "Invoice exceptions (duplicates, missing files, waiting)",
    perm: "invoices.view",
    async run() {
      const { rows } = await pool.query(
        `SELECT v.id, v.status, v.supplier_name, v.invoice_no, v.invoice_date, v.total,
                concat_ws('; ',
                  CASE WHEN NOT EXISTS (SELECT 1 FROM documents d WHERE d.invoice_id = v.id) THEN 'No file attached' END,
                  CASE WHEN v.duplicate_ok THEN 'Approved as not-a-duplicate' END,
                  CASE WHEN EXISTS (SELECT 1 FROM invoices o WHERE o.id <> v.id AND o.status NOT IN ('void','rejected')
                        AND (o.supplier_id = v.supplier_id OR lower(o.supplier_name) = lower(v.supplier_name))
                        AND lower(trim(o.invoice_no)) = lower(trim(v.invoice_no))) THEN 'Same invoice number twice' END,
                  CASE WHEN v.status IN ('review','pending_approval') AND v.created_at < now() - interval '7 days' THEN 'Waiting over 7 days' END,
                  CASE WHEN v.ocr_confidence IS NOT NULL AND v.ocr_confidence < 70 THEN 'Low OCR confidence' END
                ) AS issues
         FROM invoices v WHERE v.status NOT IN ('void','rejected') ORDER BY v.id DESC`
      );
      return {
        columns: [["id", "#", "num"], ["status", "Status"], ["supplier_name", "Supplier"], ["invoice_no", "Invoice"], ["invoice_date", "Date", "date"],
          ["total", "Total", "money"], ["issues", "Issues"]],
        rows: rows.filter((r) => r.issues),
      };
    },
  },
};

Object.assign(REPORTS, {
  daily_sales: {
    title: "Daily sales",
    dated: true,
    perm: "sales.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `WITH o AS (SELECT * FROM orders WHERE status = 'completed' AND completed_at >= $1::date AND completed_at < $2::date + 1),
         r AS (SELECT created_at::date AS d, sum(amount) AS refunds FROM order_payments WHERE kind = 'refund' AND created_at >= $1::date AND created_at < $2::date + 1 GROUP BY 1)
         SELECT d.d AS day, count(o.id)::int AS orders, COALESCE(sum(o.subtotal), 0)::numeric(14,2) AS gross, COALESCE(sum(o.discount), 0)::numeric(14,2) AS discounts,
                COALESCE(max(r.refunds), 0)::numeric(14,2) AS refunds,
                (COALESCE(sum(o.subtotal - o.discount), 0) - COALESCE(max(r.refunds), 0))::numeric(14,2) AS net_sales,
                COALESCE(sum(o.service_charge), 0)::numeric(14,2) AS service, COALESCE(sum(o.tax), 0)::numeric(14,2) AS tax,
                COALESCE(sum(o.rounding), 0)::numeric(14,2) AS rounding, COALESCE(sum(o.cost), 0)::numeric(14,2) AS cost,
                CASE WHEN count(o.id) > 0 THEN round(sum(o.total) / count(o.id), 2) END AS avg_ticket
         FROM generate_series($1::date, $2::date, interval '1 day') d(d)
           LEFT JOIN o ON o.completed_at::date = d.d LEFT JOIN r ON r.d = d.d
         GROUP BY d.d ORDER BY d.d`,
        [from, to]
      );
      const sum = (k) => round2(rows.reduce((s, r) => s + (r[k] || 0), 0));
      return {
        columns: [["day", "Day", "date"], ["orders", "Orders", "num"], ["gross", "Gross", "money"], ["discounts", "Discounts", "money"], ["refunds", "Refunds", "money"],
          ["net_sales", "Net sales", "money"], ["service", "Service chg", "money"], ["tax", "Tax", "money"], ["rounding", "Rounding", "money"], ["cost", "Recipe cost", "money"], ["avg_ticket", "Avg bill", "money"]],
        rows,
        totals: { orders: sum("orders"), gross: sum("gross"), discounts: sum("discounts"), refunds: sum("refunds"), net_sales: sum("net_sales"), service: sum("service"), tax: sum("tax"), rounding: sum("rounding"), cost: sum("cost") },
      };
    },
  },
  sales_by_item: {
    title: "Sales by menu item (top & slow sellers, margin)",
    dated: true,
    perm: "sales.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT m.name AS item, COALESCE(c.name, 'Other') AS category, COALESCE(s.qty, 0)::numeric(10,0) AS qty, COALESCE(s.revenue, 0)::numeric(14,2) AS revenue,
                COALESCE(s.cost, 0)::numeric(14,2) AS cost, (COALESCE(s.revenue, 0) - COALESCE(s.cost, 0))::numeric(14,2) AS margin,
                CASE WHEN s.revenue > 0 THEN round(100 * s.cost / s.revenue, 1) END AS cost_pct
         FROM menu_items m LEFT JOIN menu_categories c ON c.id = m.category_id
         LEFT JOIN (SELECT l.menu_item_id, sum(l.qty - l.refunded_qty) AS qty, sum(l.line_total * (1 - o.discount / NULLIF(o.subtotal, 0))) AS revenue, sum(l.cost) AS cost
                    FROM order_lines l JOIN orders o ON o.id = l.order_id
                    WHERE o.status = 'completed' AND o.completed_at >= $1::date AND o.completed_at < $2::date + 1 GROUP BY l.menu_item_id) s ON s.menu_item_id = m.id
         WHERE m.active ORDER BY revenue DESC, m.name`,
        [from, to]
      );
      return {
        columns: [["item", "Item"], ["category", "Category"], ["qty", "Sold", "num"], ["revenue", "Revenue", "money"], ["cost", "Recipe cost", "money"], ["margin", "Margin", "money"], ["cost_pct", "Cost %", "num"]],
        rows,
        totals: { qty: rows.reduce((s, r) => s + r.qty, 0), revenue: round2(rows.reduce((s, r) => s + r.revenue, 0)), cost: round2(rows.reduce((s, r) => s + r.cost, 0)), margin: round2(rows.reduce((s, r) => s + r.margin, 0)) },
      };
    },
  },
  sales_by_category: {
    title: "Sales by category & channel",
    dated: true,
    perm: "sales.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT COALESCE(l.category, 'Other') AS category, o.channel, sum(l.qty)::numeric(10,0) AS qty, sum(l.line_total)::numeric(14,2) AS revenue
         FROM order_lines l JOIN orders o ON o.id = l.order_id
         WHERE o.status = 'completed' AND o.completed_at >= $1::date AND o.completed_at < $2::date + 1
         GROUP BY 1, 2 ORDER BY revenue DESC`,
        [from, to]
      );
      return { columns: [["category", "Category"], ["channel", "Channel"], ["qty", "Items", "num"], ["revenue", "Revenue (before discounts)", "money"]], rows, totals: { revenue: round2(rows.reduce((s, r) => s + r.revenue, 0)) } };
    },
  },
  sales_by_hour: {
    title: "Sales by hour and weekday (busy times)",
    dated: true,
    perm: "sales.view",
    async run({ from, to }) {
      const { rows: raw } = await pool.query(
        `SELECT extract(hour FROM completed_at AT TIME ZONE 'Asia/Kuala_Lumpur')::int AS h, extract(isodow FROM completed_at AT TIME ZONE 'Asia/Kuala_Lumpur')::int AS d,
                sum(subtotal - discount) AS v, count(*) AS n
         FROM orders WHERE status = 'completed' AND completed_at >= $1::date AND completed_at < $2::date + 1 GROUP BY 1, 2`,
        [from, to]
      );
      const days = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
      const hours = [...new Set(raw.map((r) => r.h))].sort((a, b) => a - b);
      const rows = hours.map((h) => {
        const row = { hour: `${String(h).padStart(2, "0")}:00`, total: 0, orders: 0 };
        for (const [i, d] of days.entries()) {
          const hit = raw.find((r) => r.h === h && r.d === i + 1);
          row[d] = hit ? round2(Number(hit.v)) : null;
          row.total = round2(row.total + (hit ? Number(hit.v) : 0));
          row.orders += hit ? Number(hit.n) : 0;
        }
        return row;
      });
      return {
        columns: [["hour", "Hour"], ...days.map((d) => [d, d[0].toUpperCase() + d.slice(1), "money"]), ["total", "Total", "money"], ["orders", "Orders", "num"]],
        rows,
      };
    },
  },
  payment_methods: {
    title: "Payments by method (for bank / card / e-wallet reconciliation)",
    dated: true,
    perm: "sales.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT created_at::date AS day, method,
                COALESCE(sum(amount) FILTER (WHERE kind = 'payment'), 0)::numeric(14,2) AS received,
                COALESCE(sum(amount) FILTER (WHERE kind = 'refund'), 0)::numeric(14,2) AS refunded,
                (COALESCE(sum(amount) FILTER (WHERE kind = 'payment'), 0) - COALESCE(sum(amount) FILTER (WHERE kind = 'refund'), 0))::numeric(14,2) AS net,
                count(*)::int AS transactions
         FROM order_payments WHERE created_at >= $1::date AND created_at < $2::date + 1 GROUP BY 1, 2 ORDER BY 1, 2`,
        [from, to]
      );
      return {
        columns: [["day", "Day", "date"], ["method", "Method"], ["transactions", "Count", "num"], ["received", "Received", "money"], ["refunded", "Refunded", "money"], ["net", "Net", "money"]],
        rows,
        totals: { net: round2(rows.reduce((s, r) => s + r.net, 0)) },
      };
    },
  },
  cashier_shifts: {
    title: "Cashier shifts & cash variance",
    dated: true,
    perm: "sales.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT s.cashier, s.opened_at, s.closed_at, s.status, s.opening_float, s.expected_cash, s.counted_cash, s.variance, s.note, s.closed_by,
                (SELECT count(*)::int FROM orders o WHERE o.shift_id = s.id AND o.status = 'completed') AS orders,
                (SELECT COALESCE(sum(total), 0) FROM orders o WHERE o.shift_id = s.id AND o.status = 'completed')::numeric(14,2) AS sales
         FROM pos_shifts s WHERE s.opened_at >= $1::date AND s.opened_at < $2::date + 1 ORDER BY s.opened_at`,
        [from, to]
      );
      return {
        columns: [["cashier", "Cashier"], ["opened_at", "Opened", "datetime"], ["closed_at", "Closed", "datetime"], ["orders", "Orders", "num"], ["sales", "Sales", "money"],
          ["opening_float", "Float", "money"], ["expected_cash", "Expected cash", "money"], ["counted_cash", "Counted", "money"], ["variance", "Over / short", "money"], ["note", "Note"], ["closed_by", "Closed by"]],
        rows,
        totals: { variance: round2(rows.reduce((s, r) => s + (r.variance || 0), 0)) },
      };
    },
  },
  discounts_refunds: {
    title: "Discounts, refunds and voids",
    dated: true,
    perm: "sales.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT * FROM (
           SELECT o.created_at AS at, o.order_no, 'Discount' AS type, o.discount AS amount, o.discount_reason AS reason, o.cashier, o.discount_by AS approved_by
           FROM orders o WHERE o.discount > 0 AND o.status <> 'void' AND o.created_at >= $1::date AND o.created_at < $2::date + 1
           UNION ALL
           SELECT p.created_at, o.order_no, 'Refund (' || p.method || ')', p.amount, p.reason, p.cashier, NULL
           FROM order_payments p JOIN orders o ON o.id = p.order_id WHERE p.kind = 'refund' AND p.created_at >= $1::date AND p.created_at < $2::date + 1
           UNION ALL
           SELECT o.created_at, o.order_no, 'Void', o.total, o.void_reason, o.cashier, o.voided_by
           FROM orders o WHERE o.status = 'void' AND o.created_at >= $1::date AND o.created_at < $2::date + 1
         ) x ORDER BY at`,
        [from, to]
      );
      return { columns: [["at", "When", "datetime"], ["order_no", "Order"], ["type", "Type"], ["amount", "Amount", "money"], ["reason", "Reason"], ["cashier", "Cashier"], ["approved_by", "Approved by"]], rows };
    },
  },
  menu_costing: {
    title: "Menu costing & margins (recommended prices)",
    perm: "costs.view",
    async run() {
      const { currentRecipe } = require("../lib/recipes");
      const target = Number((await getSettings()).target_food_cost_pct) || 30;
      const { rows: items } = await pool.query(
        "SELECT m.id, m.name, m.price, COALESCE(c.name, 'Other') AS category FROM menu_items m LEFT JOIN menu_categories c ON c.id = m.category_id WHERE m.active ORDER BY c.sort, c.name, m.name"
      );
      const rows = [];
      for (const it of items) {
        const r = await currentRecipe(pool, "menu", it.id);
        const cost = r ? round2(r.unit_cost) : null;
        const costNew = r ? round2(r.unit_cost_at_last_price) : null;
        rows.push({
          category: it.category, item: it.name, price: it.price, cost, cost_pct: cost != null && it.price ? Math.round((cost / it.price) * 1000) / 10 : null,
          margin: cost != null ? round2(it.price - cost) : null, recommended: cost != null ? round2(cost / (target / 100)) : null,
          cost_at_latest_prices: costNew, flag: !r ? "No recipe" : cost && costNew > cost * 1.05 ? "Ingredient prices went up" : cost / it.price > target / 100 ? `Over ${target}% target` : "",
        });
      }
      return {
        columns: [["category", "Category"], ["item", "Item"], ["price", "Price", "money"], ["cost", "Cost / serving", "money"], ["cost_pct", "Cost %", "num"], ["margin", "Margin", "money"],
          ["recommended", `Price for ${target}% cost`, "money"], ["cost_at_latest_prices", "Cost at latest prices", "money"], ["flag", "Check"]],
        rows,
      };
    },
  },
  theoretical_vs_actual: {
    title: "Theoretical vs actual ingredient usage",
    dated: true,
    perm: "costs.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT i.cat, i.name AS item, i.unit,
                (-COALESCE(sum(m.change) FILTER (WHERE m.reason = 'sale'), 0))::numeric(12,2) AS sold_usage,
                (-COALESCE(sum(m.change) FILTER (WHERE m.reason IN ('waste','spoilage','breakage','spillage','expired','prep_loss','complimentary')), 0))::numeric(12,2) AS waste,
                (-COALESCE(sum(m.change) FILTER (WHERE m.reason IN ('out','issue','staff_meal','sampling','event','cleaning')), 0))::numeric(12,2) AS other_use,
                (-COALESCE(sum(m.change) FILTER (WHERE m.reason IN ('count','correction')), 0))::numeric(12,2) AS count_loss,
                (-COALESCE(sum(m.change) FILTER (WHERE m.change < 0 AND m.reason <> 'transfer_out'), 0) - COALESCE(sum(m.change) FILTER (WHERE m.reason IN ('count','correction') AND m.change > 0), 0))::numeric(12,2) AS actual_usage,
                round(i.avg_cost, 4) AS avg_cost
         FROM items i JOIN stock_movements m ON m.item_id = i.id
         WHERE m.created_at >= $1::date AND m.created_at < $2::date + 1
         GROUP BY i.id HAVING sum(m.change) FILTER (WHERE m.change < 0 OR m.reason IN ('count','correction')) IS NOT NULL
         ORDER BY i.cat, i.name`,
        [from, to]
      );
      for (const r of rows) {
        r.variance = round2(r.actual_usage - r.sold_usage);
        r.variance_value = round2(r.variance * r.avg_cost);
        r.variance_pct = r.sold_usage > 0 ? Math.round((r.variance / r.sold_usage) * 1000) / 10 : null;
      }
      return {
        columns: [["cat", "Category"], ["item", "Ingredient"], ["unit", "Unit"], ["sold_usage", "Should have used (recipes)", "num"], ["waste", "Recorded waste", "num"], ["other_use", "Other issues", "num"],
          ["count_loss", "Stock count loss", "num"], ["actual_usage", "Actually used", "num"], ["variance", "Difference", "num"], ["variance_pct", "Diff %", "num"], ["variance_value", "Diff value", "money"]],
        rows,
        totals: { variance_value: round2(rows.reduce((s, r) => s + r.variance_value, 0)) },
      };
    },
  },
  open_orders: {
    title: "Open purchase orders",
    perm: "purchasing.view",
    async run() {
      const { rows } = await pool.query(
        `SELECT p.po_no, s.name AS supplier, p.status, p.order_date, p.expected_date, l.description, l.qty, l.received_qty,
                GREATEST(l.qty - l.received_qty, 0) AS outstanding, l.unit, round(GREATEST(l.qty - l.received_qty, 0) * l.unit_price, 2) AS value,
                CASE WHEN p.expected_date < current_date THEN 'Late' ELSE '' END AS late
         FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id JOIN purchase_order_lines l ON l.po_id = p.id
         WHERE p.status IN ('submitted','approved','sent','partial') AND NOT l.backordered AND l.received_qty < l.qty
         ORDER BY p.expected_date NULLS LAST, p.id, l.line_no`
      );
      return {
        columns: [["po_no", "PO"], ["supplier", "Supplier"], ["status", "Status"], ["order_date", "Ordered", "date"], ["expected_date", "Expected", "date"], ["late", "Late"],
          ["description", "Item"], ["qty", "Ordered", "num"], ["received_qty", "Received", "num"], ["outstanding", "Outstanding", "num"], ["unit", "Unit"], ["value", "Value", "money"]],
        rows,
        totals: { value: round2(rows.reduce((s, r) => s + r.value, 0)) },
      };
    },
  },
  deliveries: {
    title: "Deliveries received (GRN log)",
    dated: true,
    perm: "purchasing.view",
    async run({ from, to }) {
      const { rows } = await pool.query(
        `SELECT g.grn_no, g.received_date, s.name AS supplier, p.po_no, g.status, l.description, l.received_qty, l.rejected_qty, l.reject_reason,
                l.unit_price, l.ordered_price, round(l.received_qty * l.unit_price, 2) AS value, l.batch, l.exp, g.received_by
         FROM goods_receipts g JOIN goods_receipt_lines l ON l.grn_id = g.id LEFT JOIN suppliers s ON s.id = g.supplier_id
           LEFT JOIN purchase_orders p ON p.id = g.po_id
         WHERE g.received_date BETWEEN $1 AND $2 ORDER BY g.received_date, g.id, l.id`,
        [from, to]
      );
      return {
        columns: [["grn_no", "Delivery"], ["received_date", "Date", "date"], ["supplier", "Supplier"], ["po_no", "PO"], ["status", "Status"], ["description", "Item"],
          ["received_qty", "Received", "num"], ["rejected_qty", "Rejected", "num"], ["reject_reason", "Reason"], ["unit_price", "Price", "money4"],
          ["ordered_price", "PO price", "money4"], ["value", "Value", "money"], ["batch", "Batch"], ["exp", "Expiry", "date"], ["received_by", "By"]],
        rows,
        totals: { value: round2(rows.filter((r) => r.status === "posted").reduce((s, r) => s + r.value, 0)) },
      };
    },
  },
  supplier_performance: {
    title: "Supplier performance scores",
    perm: "suppliers.view",
    async run() {
      const rows = (await supplierScores()).filter((r) => r.orders > 0);
      return {
        columns: [["supplier", "Supplier"], ["orders", "Orders", "num"], ["on_time_pct", "On time %", "num"], ["complete_pct", "Complete %", "num"],
          ["rejected_pct", "Rejected %", "num"], ["price_change_pct", "Price vs order %", "num"], ["score", "Score /100", "num"]],
        rows,
      };
    },
  },
});

router.get("/reports", (req, res) => {
  res.json(
    Object.entries(REPORTS)
      .filter(([, r]) => can(req.user.role, r.perm || "reports.view"))
      .map(([key, r]) => ({ key, title: r.title, dated: !!r.dated }))
  );
});

router.get("/reports/:name", async (req, res) => {
  const r = REPORTS[req.params.name];
  if (!r) throw new HttpError(404, "Report not found");
  if (!can(req.user.role, r.perm || "reports.view")) throw new HttpError(403, "You don't have access to this report");
  const params = range(req.query);
  const out = await r.run(params);
  res.json({ key: req.params.name, title: r.title, dated: !!r.dated, ...(r.dated ? params : {}), ...out });
});

module.exports = router;
