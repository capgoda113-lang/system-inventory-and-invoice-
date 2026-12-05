// Menu, recipes (versioned, for menu items and prep batches), costing and making prep batches.
const express = require("express");
const { pool, withTransaction } = require("../db");
const { HttpError, text, textOrNull, parseNumber, parseDate, round2, can, requirePerm, audit, getSettings, idParam } = require("../lib/core");
const { moveStock } = require("../lib/stock");
const { currentRecipe } = require("../lib/recipes");

const router = express.Router();
const KINDS = { menu: "menu_item_id", prep: "prep_item_id" };

// ---------- menu ----------

async function costMenu(items) {
  const settings = await getSettings();
  const target = Number(settings.target_food_cost_pct) || 30;
  for (const it of items) {
    const r = await currentRecipe(pool, "menu", it.id);
    it.has_recipe = !!r;
    it.cost = r ? round2(r.unit_cost) : null;
    it.cost_at_latest_prices = r ? round2(r.unit_cost_at_last_price) : null;
    it.cost_pct = r && it.price > 0 ? Math.round((r.unit_cost / it.price) * 1000) / 10 : null;
    it.margin = r ? round2(it.price - r.unit_cost) : null;
    it.recommended_price = r ? round2(r.unit_cost / (target / 100)) : null;
    it.price_rise = !!(r && r.unit_cost > 0 && r.unit_cost_at_last_price > r.unit_cost * 1.05);
    it.over_target = !!(it.cost_pct != null && it.cost_pct > target);
  }
  return { items, target };
}

router.get("/menu", requirePerm("menu.view"), async (req, res) => {
  const { rows: categories } = await pool.query("SELECT * FROM menu_categories ORDER BY sort, lower(name)");
  const { rows: items } = await pool.query(
    `SELECT m.*, c.name AS category FROM menu_items m LEFT JOIN menu_categories c ON c.id = m.category_id
     WHERE m.active OR $1 ORDER BY c.sort NULLS LAST, lower(c.name), m.sort, lower(m.name)`,
    [req.query.all === "1"]
  );
  if (can(req.user.role, "costs.view")) {
    const { target } = await costMenu(items);
    return res.json({ categories, items, target_food_cost_pct: target });
  }
  res.json({ categories, items });
});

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

function menuInput(b) {
  const f = {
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
  for (const k of Object.keys(f)) if (f[k] === undefined) delete f[k];
  if (f.name === "") throw new HttpError(400, "Name is required");
  return f;
}

router.post("/menu/items", requirePerm("menu.edit"), async (req, res) => {
  const f = menuInput(req.body || {});
  if (!f.name) throw new HttpError(400, "Name is required");
  const keys = Object.keys(f);
  try {
    const { rows } = await pool.query(
      `INSERT INTO menu_items (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`,
      Object.values(f)
    );
    await audit(null, req.user, "menu.create", "menu_item", rows[0].id, { name: rows[0].name, price: rows[0].price });
    res.status(201).json(rows[0]);
  } catch (e) {
    if (e.code === "23505") throw new HttpError(409, "A menu item with that name already exists");
    throw e;
  }
});

router.put("/menu/items/:id", requirePerm("menu.edit"), async (req, res) => {
  const id = idParam(req.params.id);
  const f = menuInput(req.body || {});
  const keys = Object.keys(f);
  if (!keys.length) throw new HttpError(400, "Nothing to update");
  const { rows: before } = await pool.query("SELECT * FROM menu_items WHERE id = $1", [id]);
  if (!before.length) throw new HttpError(404, "Menu item not found");
  try {
    const { rows } = await pool.query(
      `UPDATE menu_items SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")}, updated_at = now() WHERE id = $${keys.length + 1} RETURNING *`,
      [...Object.values(f), id]
    );
    const changes = {};
    for (const k of keys) if (String(before[0][k] ?? "") !== String(f[k] ?? "")) changes[k] = { from: before[0][k], to: f[k] };
    if (Object.keys(changes).length) await audit(null, req.user, "menu.update", "menu_item", id, { name: before[0].name, changes });
    res.json(rows[0]);
  } catch (e) {
    if (e.code === "23505") throw new HttpError(409, "A menu item with that name already exists");
    throw e;
  }
});

// ---------- recipes ----------

function stripCosts(r) {
  for (const l of r.lines) {
    delete l.cost;
    delete l.cost_at_last_price;
    delete l.avg_cost;
    delete l.last_cost;
  }
  delete r.batch_cost;
  delete r.unit_cost;
  delete r.unit_cost_at_last_price;
}

router.get("/recipes/:kind/:id", requirePerm("menu.view"), async (req, res) => {
  const col = KINDS[req.params.kind];
  if (!col) throw new HttpError(404, "Not found");
  const id = idParam(req.params.id);
  const date = parseDate(req.query.date ? String(req.query.date) : undefined) || null;
  const current = await currentRecipe(pool, req.params.kind, id, date);
  const { rows: versions } = await pool.query(
    `SELECT id, version, effective_from, yield_qty, created_by, created_at FROM recipes WHERE ${col} = $1 ORDER BY version DESC`,
    [id]
  );
  if (current && !can(req.user.role, "costs.view")) stripCosts(current);
  res.json({ current, versions });
});

// Saving always adds a new version; older versions stay for history.
router.post("/recipes/:kind/:id", requirePerm("menu.edit"), async (req, res) => {
  const kind = req.params.kind;
  const col = KINDS[kind];
  if (!col) throw new HttpError(404, "Not found");
  const id = idParam(req.params.id);
  const b = req.body || {};
  const target = await pool.query(kind === "menu" ? "SELECT id FROM menu_items WHERE id = $1" : "SELECT id FROM items WHERE id = $1", [id]);
  if (!target.rows.length) throw new HttpError(404, "Not found");
  const lines = (Array.isArray(b.lines) ? b.lines : [])
    .map((l) => ({
      item_id: Number(l.item_id), qty: parseNumber(l.qty, "quantity", { decimals: 4 }),
      waste_pct: parseNumber(l.waste_pct, "waste %") ?? 0, note: textOrNull(l.note),
    }))
    .filter((l) => l.item_id && l.qty > 0);
  if (!lines.length) throw new HttpError(400, "Add at least one ingredient with a quantity");
  if (lines.some((l) => l.waste_pct >= 100)) throw new HttpError(400, "Waste % must be under 100");
  if (kind === "prep" && lines.some((l) => l.item_id === id)) throw new HttpError(400, "A prep item can't be an ingredient of itself");
  const yieldQty = parseNumber(b.yield_qty, "yield", { decimals: 3 }) || 1;
  const r = await withTransaction(async (db) => {
    const { rows: v } = await db.query(`SELECT COALESCE(max(version), 0) + 1 AS v FROM recipes WHERE ${col} = $1`, [id]);
    const { rows } = await db.query(
      `INSERT INTO recipes (${col}, version, effective_from, yield_qty, portion_note, method, created_by)
       VALUES ($1, $2, COALESCE($3::date, current_date), $4, $5, $6, $7) RETURNING id, version, effective_from`,
      [id, v[0].v, parseDate(b.effective_from, "effective date") || null, yieldQty, textOrNull(b.portion_note), textOrNull(b.method), req.user.username]
    );
    for (const l of lines) {
      await db.query("INSERT INTO recipe_lines (recipe_id, item_id, qty, waste_pct, note) VALUES ($1, $2, $3, $4, $5)", [rows[0].id, l.item_id, l.qty, l.waste_pct, l.note]);
    }
    await audit(db, req.user, "recipe.save", `recipe_${kind}`, id, { version: rows[0].version, lines: lines.length, effective_from: rows[0].effective_from });
    return rows[0];
  });
  res.status(201).json(r);
});

// Which menu items and prep recipes use a stock item (to see who is hit by a price change).
router.get("/items/:id/used-in", requirePerm("menu.view"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (COALESCE(r.menu_item_id, -r.prep_item_id)) r.menu_item_id, r.prep_item_id,
            COALESCE(m.name, i.name) AS name, l.qty, r.version
     FROM recipe_lines l JOIN recipes r ON r.id = l.recipe_id
       LEFT JOIN menu_items m ON m.id = r.menu_item_id LEFT JOIN items i ON i.id = r.prep_item_id
     WHERE l.item_id = $1 ORDER BY COALESCE(r.menu_item_id, -r.prep_item_id), r.effective_from DESC, r.version DESC`,
    [idParam(req.params.id)]
  );
  res.json(rows);
});

// ---------- prep batches ----------

// Make a prep batch (sauce, syrup, cooked topping): takes the ingredients out of stock and adds the prep item.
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
    }
    for (const l of r.lines) {
      const need = round2(l.gross_qty * batches);
      await moveStock(db, l.item_id, -need, { reason: "issue", department: "Kitchen", note: `Used for prep batch (${batches}×)`, username: req.user.username, refType: "prep", refId: itemId });
      value += need * l.avg_cost;
    }
    const outQty = round2(r.yield_qty * batches);
    const item = await moveStock(db, itemId, outQty, {
      reason: "in", unitCost: value / outQty, note: `Prep batch made (${batches}×)${text(req.body?.note) ? ": " + text(req.body.note) : ""}`,
      username: req.user.username, refType: "prep", refId: itemId, exp: parseDate(req.body?.exp, "expiry") || null,
    });
    await audit(db, req.user, "prep.produce", "item", itemId, { batches, output: outQty });
    return item;
  });
  res.json(can(req.user.role, "costs.view") ? out : { ...out, avg_cost: undefined, last_cost: undefined });
});

module.exports = router;
module.exports.costMenu = costMenu;
