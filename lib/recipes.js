// Recipes: find the version in force and cost it from current ingredient costs.
const { round2, round4 } = require("./core");

const TARGET = { menu: "menu_item_id", prep: "prep_item_id" };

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

module.exports = { currentRecipe };
