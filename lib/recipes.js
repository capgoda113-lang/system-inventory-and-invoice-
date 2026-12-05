// Recipes: find the version in force, cost it from current ingredient costs, and work out
// how much stock a sale or a prep batch uses.
const { round2, round4 } = require("./core");

const TARGET = { menu: "menu_item_id", modifier: "modifier_id", prep: "prep_item_id" };

/** Current recipe (newest version effective on `date`) with its lines, or null. */
async function currentRecipe(db, kind, id, date = null) {
  const col = TARGET[kind];
  const { rows } = await db.query(
    `SELECT * FROM recipes WHERE ${col} = $1 AND effective_from <= COALESCE($2::date, current_date)
     ORDER BY effective_from DESC, version DESC LIMIT 1`,
    [id, date]
  );
  if (!rows.length) return null;
  const r = rows[0];
  const { rows: lines } = await db.query(
    `SELECT l.*, i.name AS item_name, i.unit, i.avg_cost, i.last_cost, i.qty AS in_stock, i.item_type
     FROM recipe_lines l JOIN items i ON i.id = l.item_id WHERE l.recipe_id = $1 ORDER BY l.id`,
    [r.id]
  );
  r.lines = lines.map((l) => {
    const gross = l.qty / (1 - (l.waste_pct || 0) / 100); // allow for trimming / melting / prep loss
    return { ...l, gross_qty: round4(gross), cost: round4(gross * l.avg_cost), cost_at_last_price: round4(gross * (l.last_cost || l.avg_cost)) };
  });
  r.batch_cost = round4(r.lines.reduce((s, l) => s + l.cost, 0));
  r.unit_cost = round4(r.batch_cost / r.yield_qty);
  r.unit_cost_at_last_price = round4(r.lines.reduce((s, l) => s + l.cost_at_last_price, 0) / r.yield_qty);
  return r;
}

/**
 * Stock needed for `qty` servings of a menu item with the chosen modifiers.
 * Returns { usage: Map(item_id -> qty), cost, missingRecipe }
 */
async function saleUsage(db, menuItemId, qty, modifierIds = []) {
  const usage = new Map();
  let cost = 0;
  const add = (recipe, servings) => {
    for (const l of recipe.lines) {
      const q = (l.gross_qty / recipe.yield_qty) * servings;
      usage.set(l.item_id, round4((usage.get(l.item_id) || 0) + q));
      cost += (l.cost / recipe.yield_qty) * servings;
    }
  };
  const r = menuItemId ? await currentRecipe(db, "menu", menuItemId) : null;
  if (r) add(r, qty);
  for (const m of modifierIds) {
    const mr = await currentRecipe(db, "modifier", m);
    if (mr) add(mr, qty);
  }
  return { usage, cost: round4(cost), missingRecipe: !r };
}

module.exports = { currentRecipe, saleUsage, round2 };
