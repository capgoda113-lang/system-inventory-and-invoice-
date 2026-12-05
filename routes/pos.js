// Menu, modifiers, recipes, prep batches, the POS (orders, payments, refunds), kitchen tickets and cash drawer shifts.
const express = require("express");
const bcrypt = require("bcryptjs");
const { pool, withTransaction } = require("../db");
const {
  HttpError, text, textOrNull, parseNumber, parseDate, round2, round4, can, requirePerm, audit, getSettings, idParam,
} = require("../lib/core");
const { moveStock } = require("../lib/stock");
const { currentRecipe, saleUsage } = require("../lib/recipes");

const router = express.Router();
const CHANNELS = ["dine_in", "takeaway", "pickup", "delivery"];
const POS_METHODS = ["cash", "card", "ewallet", "qr", "bank_transfer", "voucher", "other"];
const KITCHEN = ["new", "preparing", "ready", "served"];
const anyPerm = (...perms) => (req, res, next) => (perms.some((p) => can(req.user.role, p)) ? next() : next(new HttpError(403, "You don't have access to this")));

// ---------- menu ----------

async function menuData(req) {
  const { rows: categories } = await pool.query("SELECT * FROM menu_categories ORDER BY sort, lower(name)");
  const { rows: items } = await pool.query(
    `SELECT m.*, COALESCE(array_agg(g.group_id) FILTER (WHERE g.group_id IS NOT NULL), '{}') AS modifier_group_ids
     FROM menu_items m LEFT JOIN menu_item_modifier_groups g ON g.menu_item_id = m.id
     WHERE m.active OR $1 GROUP BY m.id ORDER BY m.sort, lower(m.name)`,
    [req.query.all === "1"]
  );
  const { rows: groups } = await pool.query("SELECT * FROM modifier_groups WHERE active ORDER BY lower(name)");
  const { rows: mods } = await pool.query("SELECT * FROM modifiers WHERE active ORDER BY group_id, sort, id");
  for (const g of groups) g.modifiers = mods.filter((m) => m.group_id === g.id);
  if (can(req.user.role, "costs.view")) {
    const settings = await getSettings();
    const target = Number(settings.target_food_cost_pct) || 30;
    for (const it of items) {
      const r = await currentRecipe(pool, "menu", it.id);
      it.has_recipe = !!r;
      it.cost = r ? round2(r.unit_cost) : null;
      it.cost_pct = r && it.price > 0 ? Math.round((r.unit_cost / it.price) * 1000) / 10 : null;
      it.margin = r ? round2(it.price - r.unit_cost) : null;
      it.recommended_price = r ? round2(r.unit_cost / (target / 100)) : null;
    }
  }
  return { categories, items, groups };
}

router.get("/menu", anyPerm("menu.view", "pos.sell"), async (req, res) => res.json(await menuData(req)));

router.post("/menu/categories", requirePerm("menu.edit"), async (req, res) => {
  const name = text(req.body?.name);
  if (!name) throw new HttpError(400, "Name is required");
  try {
    const { rows } = await pool.query("INSERT INTO menu_categories (name, sort) VALUES ($1, $2) RETURNING *", [name, Number(req.body?.sort) || 0]);
    res.status(201).json(rows[0]);
  } catch (e) {
    if (e.code === "23505") throw new HttpError(409, "That category already exists");
    throw e;
  }
});

router.put("/menu/categories/:id", requirePerm("menu.edit"), async (req, res) => {
  const b = req.body || {};
  const { rows } = await pool.query(
    "UPDATE menu_categories SET name = COALESCE($1, name), sort = COALESCE($2, sort), active = COALESCE($3, active) WHERE id = $4 RETURNING *",
    [textOrNull(b.name), b.sort == null ? null : Number(b.sort), b.active == null ? null : !!b.active, idParam(req.params.id)]
  );
  if (!rows.length) throw new HttpError(404, "Category not found");
  res.json(rows[0]);
});

async function saveMenuItem(db, id, b) {
  const fields = {
    category_id: b.category_id === undefined ? undefined : Number(b.category_id) || null,
    name: b.name === undefined ? undefined : text(b.name),
    description: b.description === undefined ? undefined : textOrNull(b.description),
    price: parseNumber(b.price, "price"),
    sku: b.sku === undefined ? undefined : textOrNull(b.sku),
    sort: b.sort === undefined ? undefined : Number(b.sort) || 0,
    available: b.available === undefined ? undefined : !!b.available,
    active: b.active === undefined ? undefined : !!b.active,
    seasonal: b.seasonal === undefined ? undefined : !!b.seasonal,
  };
  for (const k of Object.keys(fields)) if (fields[k] === undefined) delete fields[k];
  if (!id && !fields.name) throw new HttpError(400, "Name is required");
  if (fields.name === "") throw new HttpError(400, "Name is required");
  const keys = Object.keys(fields);
  try {
    if (id) {
      if (keys.length) {
        const { rowCount } = await db.query(
          `UPDATE menu_items SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")}, updated_at = now() WHERE id = $${keys.length + 1}`,
          [...Object.values(fields), id]
        );
        if (!rowCount) throw new HttpError(404, "Menu item not found");
      }
    } else {
      const { rows } = await db.query(
        `INSERT INTO menu_items (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
        Object.values(fields)
      );
      id = rows[0].id;
    }
  } catch (e) {
    if (e.code === "23505") throw new HttpError(409, "A menu item with that name already exists");
    throw e;
  }
  if (Array.isArray(b.modifier_group_ids)) {
    await db.query("DELETE FROM menu_item_modifier_groups WHERE menu_item_id = $1", [id]);
    for (const g of b.modifier_group_ids.map(Number).filter(Boolean)) {
      await db.query("INSERT INTO menu_item_modifier_groups (menu_item_id, group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, g]);
    }
  }
  return id;
}

router.post("/menu/items", requirePerm("menu.edit"), async (req, res) => {
  const id = await withTransaction((db) => saveMenuItem(db, null, req.body || {}));
  await audit(null, req.user, "menu.create", "menu_item", id, { name: req.body?.name, price: req.body?.price });
  res.status(201).json({ id });
});

router.put("/menu/items/:id", requirePerm("menu.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const { rows: before } = await pool.query("SELECT name, price FROM menu_items WHERE id = $1", [id]);
  await withTransaction((db) => saveMenuItem(db, id, req.body || {}));
  const price = parseNumber(req.body?.price, "price");
  if (before.length && price !== undefined && price !== before[0].price) {
    await audit(null, req.user, "menu.price", "menu_item", id, { name: before[0].name, changes: { price: { from: before[0].price, to: price } } });
  }
  res.json({ id });
});

// Quick sold-out switch from the POS or kitchen.
router.post("/menu/items/:id/available", anyPerm("menu.edit", "kitchen.view"), async (req, res) => {
  const { rows } = await pool.query("UPDATE menu_items SET available = $1, updated_at = now() WHERE id = $2 RETURNING id, name, available", [!!req.body?.available, idParam(req.params.id)]);
  if (!rows.length) throw new HttpError(404, "Menu item not found");
  res.json(rows[0]);
});

router.post("/menu/modifier-groups", requirePerm("menu.edit"), async (req, res) => saveGroup(req, res, null));
router.put("/menu/modifier-groups/:id", requirePerm("menu.edit"), async (req, res) => saveGroup(req, res, idParam(req.params.id)));

async function saveGroup(req, res, id) {
  const b = req.body || {};
  const name = text(b.name);
  if (!name) throw new HttpError(400, "Name is required");
  const out = await withTransaction(async (db) => {
    if (id) {
      const { rowCount } = await db.query("UPDATE modifier_groups SET name = $1, required = $2, multi = $3, active = $4 WHERE id = $5", [name, !!b.required, b.multi !== false, b.active !== false, id]);
      if (!rowCount) throw new HttpError(404, "Group not found");
    } else {
      id = (await db.query("INSERT INTO modifier_groups (name, required, multi) VALUES ($1, $2, $3) RETURNING id", [name, !!b.required, b.multi !== false])).rows[0].id;
    }
    const keep = [];
    for (const [i, m] of (Array.isArray(b.modifiers) ? b.modifiers : []).entries()) {
      const mName = text(m.name);
      if (!mName) continue;
      const price = parseNumber(m.price, "add-on price", { allowNegative: true }) ?? 0;
      if (m.id) {
        await db.query("UPDATE modifiers SET name = $1, price = $2, sort = $3, active = true WHERE id = $4 AND group_id = $5", [mName, price, i, Number(m.id), id]);
        keep.push(Number(m.id));
      } else {
        keep.push((await db.query("INSERT INTO modifiers (group_id, name, price, sort) VALUES ($1, $2, $3, $4) RETURNING id", [id, mName, price, i])).rows[0].id);
      }
    }
    // Removed options are switched off, not deleted, so old orders still show them.
    await db.query("UPDATE modifiers SET active = false WHERE group_id = $1 AND NOT (id = ANY($2::int[]))", [id, keep]);
    return { id };
  });
  res.status(id ? 200 : 201).json(out);
}

// ---------- recipes ----------

const KINDS = { menu: "menu_item_id", modifier: "modifier_id", prep: "prep_item_id" };

router.get("/recipes/:kind/:id", anyPerm("menu.view", "prep.produce"), async (req, res) => {
  const col = KINDS[req.params.kind];
  if (!col) throw new HttpError(404, "Not found");
  const id = idParam(req.params.id);
  const current = await currentRecipe(pool, req.params.kind, id);
  const { rows: versions } = await pool.query(`SELECT id, version, effective_from, yield_qty, created_by, created_at FROM recipes WHERE ${col} = $1 ORDER BY version DESC`, [id]);
  if (current && !can(req.user.role, "costs.view")) {
    for (const l of current.lines) delete l.cost, delete l.cost_at_last_price, delete l.avg_cost, delete l.last_cost;
    delete current.batch_cost, delete current.unit_cost, delete current.unit_cost_at_last_price;
  }
  res.json({ current, versions });
});

// Saving a recipe always adds a new version (history is kept).
router.post("/recipes/:kind/:id", requirePerm("menu.edit"), async (req, res) => {
  const kind = req.params.kind;
  const col = KINDS[kind];
  if (!col) throw new HttpError(404, "Not found");
  const id = idParam(req.params.id);
  const b = req.body || {};
  const lines = (Array.isArray(b.lines) ? b.lines : [])
    .map((l) => ({ item_id: Number(l.item_id), qty: parseNumber(l.qty, "quantity", { decimals: 4 }), waste_pct: parseNumber(l.waste_pct, "waste %") ?? 0, note: textOrNull(l.note) }))
    .filter((l) => l.item_id && l.qty > 0);
  if (!lines.length) throw new HttpError(400, "Add at least one ingredient");
  if (lines.some((l) => l.waste_pct >= 100)) throw new HttpError(400, "Waste % must be under 100");
  if (kind === "prep" && lines.some((l) => l.item_id === id)) throw new HttpError(400, "A prep item can't be an ingredient of itself");
  const yieldQty = parseNumber(b.yield_qty, "yield", { decimals: 3 }) || 1;
  const r = await withTransaction(async (db) => {
    const { rows: v } = await db.query(`SELECT COALESCE(max(version), 0) + 1 AS v FROM recipes WHERE ${col} = $1`, [id]);
    const { rows } = await db.query(
      `INSERT INTO recipes (${col}, version, effective_from, yield_qty, portion_note, method, created_by)
       VALUES ($1, $2, COALESCE($3::date, current_date), $4, $5, $6, $7) RETURNING id, version`,
      [id, v[0].v, parseDate(b.effective_from, "effective date") || null, yieldQty, textOrNull(b.portion_note), textOrNull(b.method), req.user.username]
    );
    for (const l of lines) {
      await db.query("INSERT INTO recipe_lines (recipe_id, item_id, qty, waste_pct, note) VALUES ($1, $2, $3, $4, $5)", [rows[0].id, l.item_id, l.qty, l.waste_pct, l.note]);
    }
    await audit(db, req.user, "recipe.save", `recipe_${kind}`, id, { version: rows[0].version, lines: lines.length });
    return rows[0];
  });
  res.status(201).json(r);
});

// Make a prep batch (sauce, syrup, cooked topping): uses the ingredients and adds the prep item to stock.
router.post("/prep/:itemId/produce", requirePerm("prep.produce"), async (req, res) => {
  const itemId = idParam(req.params.itemId);
  const batches = parseNumber(req.body?.batches, "batches", { required: true, decimals: 3 });
  if (!(batches > 0)) throw new HttpError(400, "Batches must be above zero");
  const out = await withTransaction(async (db) => {
    const r = await currentRecipe(db, "prep", itemId);
    if (!r) throw new HttpError(400, "This prep item has no recipe yet");
    let value = 0;
    for (const l of r.lines) {
      const need = round2(l.gross_qty * batches);
      if (l.in_stock < need) throw new HttpError(400, `Not enough ${l.item_name}: need ${need} ${l.unit}, have ${l.in_stock}`);
      await moveStock(db, l.item_id, -need, { reason: "issue", department: "Kitchen", note: `Prep: ${batches} batch(es)`, username: req.user.username, refType: "prep", refId: itemId });
      value += need * l.avg_cost;
    }
    const outQty = round2(r.yield_qty * batches);
    const item = await moveStock(db, itemId, outQty, { reason: "in", unitCost: value / outQty, note: `Prep batch made (${batches}×)`, username: req.user.username, refType: "prep", refId: itemId });
    await audit(db, req.user, "prep.produce", "item", itemId, { batches, output: outQty });
    return item;
  });
  res.json(out);
});

// ---------- shifts (cash drawer) ----------

const myShift = async (db, username) => (await db.query("SELECT * FROM pos_shifts WHERE cashier = $1 AND status = 'open'", [username])).rows[0] || null;

async function shiftSummary(db, shift) {
  const { rows } = await db.query(
    `SELECT method, kind, sum(amount)::numeric(12,2) AS amount, count(*)::int AS n FROM order_payments WHERE shift_id = $1 GROUP BY method, kind`,
    [shift.id]
  );
  const by = {};
  for (const r of rows) {
    by[r.method] = by[r.method] || { payments: 0, refunds: 0, count: 0 };
    by[r.method][r.kind === "refund" ? "refunds" : "payments"] += r.amount;
    by[r.method].count += r.n;
  }
  const cash = by.cash || { payments: 0, refunds: 0 };
  const { rows: o } = await db.query("SELECT count(*)::int AS orders, COALESCE(sum(total), 0)::numeric(12,2) AS sales FROM orders WHERE shift_id = $1 AND status = 'completed'", [shift.id]);
  return { ...shift, by_method: by, orders: o[0].orders, sales: o[0].sales, expected_cash_now: round2(shift.opening_float + cash.payments - cash.refunds) };
}

router.get("/pos/shift", requirePerm("pos.sell"), async (req, res) => {
  const s = await myShift(pool, req.user.username);
  res.json(s ? await shiftSummary(pool, s) : null);
});

router.post("/pos/shift/open", requirePerm("pos.sell"), async (req, res) => {
  const float = parseNumber(req.body?.opening_float, "opening float") ?? 0;
  if (await myShift(pool, req.user.username)) throw new HttpError(400, "Your cash drawer is already open");
  const { rows } = await pool.query("INSERT INTO pos_shifts (cashier, opening_float) VALUES ($1, $2) RETURNING *", [req.user.username, float]);
  await audit(null, req.user, "shift.open", "pos_shift", rows[0].id, { opening_float: float });
  res.status(201).json(await shiftSummary(pool, rows[0]));
});

router.post("/pos/shift/:id/close", requirePerm("pos.sell"), async (req, res) => {
  const id = idParam(req.params.id);
  const counted = parseNumber(req.body?.counted_cash, "counted cash", { required: true });
  const out = await withTransaction(async (db) => {
    const { rows } = await db.query("SELECT * FROM pos_shifts WHERE id = $1 FOR UPDATE", [id]);
    const s = rows[0];
    if (!s) throw new HttpError(404, "Shift not found");
    if (s.status !== "open") throw new HttpError(400, "This shift is already closed");
    if (s.cashier !== req.user.username && !can(req.user.role, "pos.close_any_shift")) throw new HttpError(403, "Only the cashier or a manager can close this drawer");
    const sum = await shiftSummary(db, s);
    const variance = round2(counted - sum.expected_cash_now);
    await db.query(
      "UPDATE pos_shifts SET status = 'closed', closed_at = now(), expected_cash = $1, counted_cash = $2, variance = $3, note = $4, closed_by = $5 WHERE id = $6",
      [sum.expected_cash_now, counted, variance, textOrNull(req.body?.note), req.user.username, id]
    );
    await audit(db, req.user, "shift.close", "pos_shift", id, { expected: sum.expected_cash_now, counted, variance });
    return shiftSummary(db, (await db.query("SELECT * FROM pos_shifts WHERE id = $1", [id])).rows[0]);
  });
  res.json(out);
});

router.get("/pos/shifts", anyPerm("sales.view", "pos.close_any_shift"), async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM pos_shifts ORDER BY opened_at DESC LIMIT 100");
  res.json(await Promise.all(rows.map((s) => shiftSummary(pool, s))));
});

// ---------- orders ----------

async function verifyOverride(override) {
  if (!override?.username || !override?.password) return null;
  const { rows } = await pool.query("SELECT id, username, role, password_hash, active FROM users WHERE username = $1", [text(override.username).toLowerCase()]);
  const u = rows[0];
  if (!u || !u.active || !(await bcrypt.compare(String(override.password), u.password_hash))) throw new HttpError(403, "Manager login is wrong");
  if (!can(u.role, "pos.discount_override")) throw new HttpError(403, `${u.username} can't approve this`);
  return u.username;
}

async function priceOrder(db, b, user, settings) {
  const channel = CHANNELS.includes(b.channel) ? b.channel : "takeaway";
  const lines = [];
  for (const raw of Array.isArray(b.lines) ? b.lines : []) {
    const qty = parseNumber(raw.qty, "quantity") ?? 1;
    if (!(qty > 0)) continue;
    const { rows } = await db.query(
      "SELECT m.*, c.name AS category FROM menu_items m LEFT JOIN menu_categories c ON c.id = m.category_id WHERE m.id = $1",
      [Number(raw.menu_item_id)]
    );
    const m = rows[0];
    if (!m || !m.active) throw new HttpError(400, "A menu item no longer exists");
    if (!m.available) throw new HttpError(400, `${m.name} is sold out`);
    const modIds = Array.isArray(raw.modifier_ids) ? raw.modifier_ids.map(Number).filter(Boolean) : [];
    const { rows: mods } = modIds.length
      ? await db.query(
          `SELECT md.id, md.name, md.price FROM modifiers md JOIN menu_item_modifier_groups g ON g.group_id = md.group_id
           WHERE md.id = ANY($1::int[]) AND g.menu_item_id = $2 AND md.active`,
          [modIds, m.id]
        )
      : { rows: [] };
    if (mods.length !== modIds.length) throw new HttpError(400, `An add-on isn't available for ${m.name}`);
    const { rows: req } = await db.query(
      `SELECT g.name FROM modifier_groups g JOIN menu_item_modifier_groups mg ON mg.group_id = g.id
       WHERE mg.menu_item_id = $1 AND g.required AND g.active
         AND NOT EXISTS (SELECT 1 FROM modifiers md WHERE md.group_id = g.id AND md.id = ANY($2::int[]))`,
      [m.id, modIds]
    );
    if (req.length) throw new HttpError(400, `${m.name}: choose ${req.map((r) => r.name).join(", ")}`);
    const unit = round2(m.price + mods.reduce((s, x) => s + x.price, 0));
    lines.push({ menu_item_id: m.id, name: m.name, category: m.category, qty, unit_price: unit, modifiers: mods, line_total: round2(unit * qty), note: textOrNull(raw.note) });
  }
  if (!lines.length) throw new HttpError(400, "The order is empty");
  const subtotal = round2(lines.reduce((s, l) => s + l.line_total, 0));
  let discount = 0;
  let discountBy = null;
  if (b.discount && Number(b.discount.value) > 0) {
    const v = parseNumber(b.discount.value, "discount");
    discount = b.discount.type === "amount" ? v : round2((subtotal * v) / 100);
    discount = Math.min(discount, subtotal);
    const pct = subtotal ? (discount / subtotal) * 100 : 0;
    if (!text(b.discount.reason)) throw new HttpError(400, "Give a reason for the discount");
    const limit = Number(settings.discount_limit_pct) || 0;
    if (pct > limit + 0.001 && !can(user.role, "pos.discount_override")) {
      discountBy = await verifyOverride(b.override);
      if (!discountBy) throw new HttpError(403, `Discounts over ${limit}% need a manager`);
    } else discountBy = user.username;
  }
  const scPct = Number(settings.service_charge_pct) || 0;
  const scApplies = scPct > 0 && (channel === "dine_in" || settings.service_charge_dine_in_only === false);
  const service = scApplies ? round2(((subtotal - discount) * scPct) / 100) : 0;
  const tax = round2(((subtotal - discount + service) * (Number(settings.sales_tax_pct) || 0)) / 100);
  const total = round2(subtotal - discount + service + tax);
  return {
    channel, lines, subtotal, discount, discount_reason: discount ? text(b.discount.reason) : null, discount_by: discount ? discountBy : null,
    service_charge: service, tax, total,
  };
}

// Apply payments; when the order is fully paid it is completed and its recipes are taken out of stock.
async function applyPayments(db, user, orderId, payments, settings) {
  const shift = await myShift(db, user.username);
  if (payments.length && !shift) throw new HttpError(400, "Open your cash drawer before taking payments");
  const { rows } = await db.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
  const o = rows[0];
  if (o.status !== "open") throw new HttpError(400, "This order is already closed");
  const { rows: paidRows } = await db.query("SELECT COALESCE(sum(amount), 0) AS paid, count(*) FILTER (WHERE method <> 'cash')::int AS noncash FROM order_payments WHERE order_id = $1 AND kind = 'payment'", [orderId]);
  let paid = paidRows[0].paid;
  const allCash = paidRows[0].noncash === 0 && payments.every((p) => p.method === "cash");
  // Malaysian cash rounding to the nearest 5 sen when the bill is paid entirely in cash.
  let due = o.total;
  let rounding = 0;
  if (allCash && settings.cash_rounding !== false && payments.length) {
    due = Math.round(o.total * 20) / 20;
    rounding = round2(due - o.total);
  }
  for (const p of payments) {
    const method = POS_METHODS.includes(p.method) ? p.method : "other";
    const remaining = round2(due - paid);
    if (remaining <= 0) break;
    let amount;
    let tendered = null;
    let change = null;
    if (method === "cash") {
      tendered = parseNumber(p.tendered ?? p.amount, "cash received", { required: true });
      amount = Math.min(tendered, remaining);
      change = round2(tendered - amount);
    } else {
      amount = parseNumber(p.amount, "amount", { required: true });
      if (amount > remaining + 0.001) throw new HttpError(400, `Only RM ${remaining.toFixed(2)} is due`);
    }
    if (!(amount > 0)) continue;
    await db.query(
      "INSERT INTO order_payments (order_id, kind, method, amount, tendered, change, reference, cashier, shift_id) VALUES ($1, 'payment', $2, $3, $4, $5, $6, $7, $8)",
      [orderId, method, round2(amount), tendered, change, textOrNull(p.reference), user.username, shift.id]
    );
    paid = round2(paid + amount);
  }
  if (paid + 0.001 < due) return { completed: false, due: round2(due - paid) };

  // Completed: take the recipe ingredients out of stock (never blocking the sale) and record the cost.
  const { rows: lines } = await db.query("SELECT * FROM order_lines WHERE order_id = $1", [orderId]);
  const totalUsage = new Map();
  let cost = 0;
  for (const l of lines) {
    const u = await saleUsage(db, l.menu_item_id, l.qty, (l.modifiers || []).map((m) => m.id));
    await db.query("UPDATE order_lines SET cost = $1 WHERE id = $2", [u.cost, l.id]);
    cost += u.cost;
    for (const [itemId, q] of u.usage) totalUsage.set(itemId, round4((totalUsage.get(itemId) || 0) + q));
  }
  for (const [itemId, need] of totalUsage) {
    const { rows: it } = await db.query("SELECT qty FROM items WHERE id = $1", [itemId]);
    if (!it.length) continue;
    const take = round2(Math.min(it[0].qty, need));
    const short = round2(need - take);
    if (take > 0) {
      await moveStock(db, itemId, -take, {
        reason: "sale", note: `Order ${o.order_no}${short > 0 ? ` (short by ${short})` : ""}`, username: user.username, refType: "order", refId: orderId,
      });
    } else if (short > 0) {
      await db.query(
        "INSERT INTO stock_movements (item_id, item_name, change, qty_after, reason, note, username, ref_type, ref_id) SELECT id, name, 0, qty, 'sale', $2, $3, 'order', $4 FROM items WHERE id = $1",
        [itemId, `Order ${o.order_no}: none in stock, short by ${short}`, user.username, orderId]
      );
    }
  }
  await db.query("UPDATE orders SET status = 'completed', completed_at = now(), rounding = $1, cost = $2, shift_id = COALESCE(shift_id, $3) WHERE id = $4", [rounding, round2(cost), shift?.id, orderId]);
  return { completed: true, due: 0 };
}

async function loadOrder(db, req, id) {
  const { rows } = await db.query("SELECT * FROM orders WHERE id = $1", [id]);
  if (!rows.length) throw new HttpError(404, "Order not found");
  const o = rows[0];
  o.lines = (await db.query("SELECT * FROM order_lines WHERE order_id = $1 ORDER BY id", [id])).rows;
  o.payments = (await db.query("SELECT * FROM order_payments WHERE order_id = $1 ORDER BY id", [id])).rows;
  o.paid = round2(o.payments.filter((p) => p.kind === "payment").reduce((s, p) => s + p.amount, 0));
  o.change = round2(o.payments.reduce((s, p) => s + (p.change || 0), 0));
  o.balance = round2(o.total + o.rounding - o.paid);
  if (!can(req.user.role, "costs.view")) {
    delete o.cost;
    o.lines.forEach((l) => delete l.cost);
  }
  return o;
}

router.post("/orders", requirePerm("pos.sell"), async (req, res) => {
  const b = req.body || {};
  const settings = await getSettings();
  const o = await withTransaction(async (db) => {
    const priced = await priceOrder(db, b, req.user, settings);
    await db.query("SELECT pg_advisory_xact_lock(727275)");
    const { rows: n } = await db.query("SELECT count(*)::int + 1 AS n FROM orders WHERE created_at >= date_trunc('day', now())");
    const d = new Date();
    const orderNo = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(n[0].n).padStart(3, "0")}`;
    const shift = await myShift(db, req.user.username);
    const { rows } = await db.query(
      `INSERT INTO orders (order_no, channel, table_no, customer_name, subtotal, discount, discount_reason, discount_by, service_charge, tax, total, note, cashier, shift_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [orderNo, priced.channel, textOrNull(b.table_no), textOrNull(b.customer_name), priced.subtotal, priced.discount, priced.discount_reason, priced.discount_by,
        priced.service_charge, priced.tax, priced.total, textOrNull(b.note), req.user.username, shift?.id || null]
    );
    const id = rows[0].id;
    for (const l of priced.lines) {
      await db.query(
        "INSERT INTO order_lines (order_id, menu_item_id, name, category, qty, unit_price, modifiers, line_total, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [id, l.menu_item_id, l.name, l.category, l.qty, l.unit_price, JSON.stringify(l.modifiers), l.line_total, l.note]
      );
    }
    if (priced.discount) await audit(db, req.user, "order.discount", "order", id, { amount: priced.discount, reason: priced.discount_reason, approved_by: priced.discount_by });
    const payments = Array.isArray(b.payments) ? b.payments : [];
    if (payments.length) await applyPayments(db, req.user, id, payments, settings);
    return loadOrder(db, req, id);
  });
  res.status(201).json(o);
});

router.post("/orders/:id/pay", requirePerm("pos.sell"), async (req, res) => {
  const id = idParam(req.params.id);
  const settings = await getSettings();
  const o = await withTransaction(async (db) => {
    const payments = Array.isArray(req.body?.payments) ? req.body.payments : [];
    if (!payments.length) throw new HttpError(400, "Enter a payment");
    await applyPayments(db, req.user, id, payments, settings);
    return loadOrder(db, req, id);
  });
  res.json(o);
});

router.get("/orders", anyPerm("pos.sell", "sales.view", "kitchen.view"), async (req, res) => {
  const date = parseDate(req.query.date ? String(req.query.date) : undefined) || null;
  const params = [date];
  let where = "o.created_at >= COALESCE($1::date, current_date) AND o.created_at < COALESCE($1::date, current_date) + 1";
  if (req.query.status) {
    params.push(String(req.query.status));
    where += ` AND o.status = $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT o.id, o.order_no, o.channel, o.table_no, o.customer_name, o.status, o.kitchen_status, o.total, o.refunded, o.cashier, o.created_at, o.completed_at,
            (SELECT COALESCE(sum(amount), 0) FROM order_payments p WHERE p.order_id = o.id AND p.kind = 'payment') AS paid,
            (SELECT string_agg(qty::int || '× ' || name, ', ') FROM order_lines l WHERE l.order_id = o.id) AS summary
     FROM orders o WHERE ${where} ORDER BY o.id DESC LIMIT 500`,
    params
  );
  res.json(rows);
});

router.get("/orders/:id", anyPerm("pos.sell", "sales.view", "kitchen.view"), async (req, res) => {
  res.json(await loadOrder(pool, req, idParam(req.params.id)));
});

router.post("/orders/:id/void", requirePerm("pos.sell"), async (req, res) => {
  const id = idParam(req.params.id);
  const reason = text(req.body?.reason);
  if (!reason) throw new HttpError(400, "Please give a reason");
  const o = await withTransaction(async (db) => {
    const { rows } = await db.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [id]);
    if (!rows.length) throw new HttpError(404, "Order not found");
    if (rows[0].status !== "open") throw new HttpError(400, "Only unpaid open orders can be voided. Use a refund for paid orders.");
    const { rows: p } = await db.query("SELECT count(*)::int AS n FROM order_payments WHERE order_id = $1", [id]);
    if (p[0].n && !can(req.user.role, "pos.refund")) throw new HttpError(403, "This order has a part payment; a manager must void it");
    if (p[0].n) throw new HttpError(400, "Refund the part payment first");
    await db.query("UPDATE orders SET status = 'void', void_reason = $1, voided_by = $2 WHERE id = $3", [reason, req.user.username, id]);
    await audit(db, req.user, "order.void", "order", id, { reason, total: rows[0].total });
    return loadOrder(db, req, id);
  });
  res.json(o);
});

// Refund (money back) on a completed order. Food already made is not returned to stock.
router.post("/orders/:id/refund", requirePerm("pos.sell"), async (req, res) => {
  const id = idParam(req.params.id);
  const b = req.body || {};
  const reason = text(b.reason);
  if (!reason) throw new HttpError(400, "Please give a reason");
  let approver = can(req.user.role, "pos.refund") ? req.user.username : await verifyOverrideRefund(b.override);
  if (!approver) throw new HttpError(403, "Refunds need a manager");
  const settings = await getSettings();
  const o = await withTransaction(async (db) => {
    const { rows } = await db.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [id]);
    const cur = rows[0];
    if (!cur) throw new HttpError(404, "Order not found");
    if (cur.status !== "completed") throw new HttpError(400, "Only completed orders can be refunded");
    let amount = 0;
    if (Array.isArray(b.lines) && b.lines.length) {
      for (const rl of b.lines) {
        const { rows: lr } = await db.query("SELECT * FROM order_lines WHERE id = $1 AND order_id = $2 FOR UPDATE", [Number(rl.line_id), id]);
        const l = lr[0];
        const q = parseNumber(rl.qty, "quantity") ?? 0;
        if (!l || !(q > 0)) continue;
        if (q > l.qty - l.refunded_qty) throw new HttpError(400, `Only ${l.qty - l.refunded_qty} of ${l.name} can be refunded`);
        await db.query("UPDATE order_lines SET refunded_qty = refunded_qty + $1 WHERE id = $2", [q, l.id]);
        // share of order-level discount/service/tax
        amount += cur.subtotal ? (l.unit_price * q * cur.total) / cur.subtotal : 0;
      }
      amount = round2(amount);
    } else amount = parseNumber(b.amount, "amount", { required: true });
    const max = round2(cur.total + cur.rounding - cur.refunded);
    if (!(amount > 0)) throw new HttpError(400, "Nothing to refund");
    if (amount > max + 0.001) throw new HttpError(400, `At most RM ${max.toFixed(2)} can be refunded`);
    const method = POS_METHODS.includes(b.method) ? b.method : "cash";
    const shift = await myShift(db, req.user.username);
    if (method === "cash" && !shift) throw new HttpError(400, "Open your cash drawer to give a cash refund");
    await db.query(
      "INSERT INTO order_payments (order_id, kind, method, amount, reason, cashier, shift_id) VALUES ($1, 'refund', $2, $3, $4, $5, $6)",
      [id, method, amount, reason, req.user.username, shift?.id || null]
    );
    await db.query("UPDATE orders SET refunded = refunded + $1 WHERE id = $2", [amount, id]);
    await audit(db, req.user, "order.refund", "order", id, { amount, method, reason, approved_by: approver });
    return loadOrder(db, req, id);
  });
  res.json(o);
});

async function verifyOverrideRefund(override) {
  if (!override?.username) return null;
  const { rows } = await pool.query("SELECT username, role, password_hash, active FROM users WHERE username = $1", [text(override.username).toLowerCase()]);
  const u = rows[0];
  if (!u || !u.active || !(await bcrypt.compare(String(override.password || ""), u.password_hash))) throw new HttpError(403, "Manager login is wrong");
  if (!can(u.role, "pos.refund")) throw new HttpError(403, `${u.username} can't approve refunds`);
  return u.username;
}

// ---------- kitchen ----------

router.get("/kitchen", requirePerm("kitchen.view"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT o.id, o.order_no, o.channel, o.table_no, o.customer_name, o.kitchen_status, o.status, o.note, o.created_at
     FROM orders o WHERE o.status <> 'void' AND o.kitchen_status <> 'served' AND o.created_at >= now() - interval '18 hours'
     ORDER BY o.id`
  );
  for (const o of rows) o.lines = (await pool.query("SELECT name, qty, modifiers, note FROM order_lines WHERE order_id = $1 ORDER BY id", [o.id])).rows;
  res.json(rows);
});

router.post("/orders/:id/kitchen", requirePerm("kitchen.view"), async (req, res) => {
  const status = KITCHEN.includes(req.body?.kitchen_status) ? req.body.kitchen_status : null;
  if (!status) throw new HttpError(400, "Unknown status");
  const { rows } = await pool.query("UPDATE orders SET kitchen_status = $1 WHERE id = $2 RETURNING id, kitchen_status", [status, idParam(req.params.id)]);
  if (!rows.length) throw new HttpError(404, "Order not found");
  res.json(rows[0]);
});

router.get("/meta/pos", (req, res) => res.json({ channels: CHANNELS, methods: POS_METHODS }));

module.exports = { router };
