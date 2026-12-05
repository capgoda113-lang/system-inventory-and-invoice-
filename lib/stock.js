// The stock ledger. Every quantity change goes through moveStock so that the item's quantity,
// its weighted-average cost and the immutable stock_movements log always agree.
const { HttpError, round2, round4 } = require("./core");

const WASTE_REASONS = ["waste", "spoilage", "breakage", "spillage", "expired", "prep_loss", "complimentary"];
const OUT_REASONS = ["out", "issue", "staff_meal", "sampling", "event", "cleaning", "transfer_out", ...WASTE_REASONS];
const IN_REASONS = ["in", "receive", "return", "transfer_in"];
const SYSTEM_REASONS = ["initial", "correction", "count", "invoice", "adjust", "sale"];
const ALL_REASONS = [...IN_REASONS, ...OUT_REASONS, ...SYSTEM_REASONS];

const ITEM_COLUMNS = `id, cat, name, unit, qty, min, exp, sku, item_type, supplier_id, location, purchase_unit,
  units_per_purchase, last_cost, avg_cost, max_qty, reorder_qty, lead_time_days, batch, notes, active, updated_at`;

/**
 * Change an item's stock and write a ledger entry.
 * opts: reason, note, username, unitCost (for stock coming in), department, refType, refId, batch, exp
 */
async function moveStock(db, itemId, change, opts = {}) {
  change = round2(change);
  if (!change) throw new HttpError(400, "change cannot be zero");
  const { rows: found } = await db.query("SELECT * FROM items WHERE id = $1 FOR UPDATE", [itemId]);
  const before = found[0];
  if (!before) throw new HttpError(404, "Item not found");
  const qty = round2(before.qty + change);
  if (qty < 0) throw new HttpError(400, `Only ${before.qty} ${before.unit} of ${before.name} in stock`);

  let avg = before.avg_cost;
  let last = before.last_cost;
  let unitCost = before.avg_cost;
  if (change > 0 && opts.unitCost != null && opts.unitCost >= 0) {
    unitCost = round4(opts.unitCost);
    last = unitCost;
    avg = before.qty > 0 && before.avg_cost > 0 ? round4((before.qty * before.avg_cost + change * unitCost) / qty) : unitCost;
  }

  const setExp = opts.exp && change > 0 ? opts.exp : null;
  const { rows } = await db.query(
    `UPDATE items SET qty = $1, avg_cost = $2, last_cost = $3, exp = COALESCE($4, exp),
            batch = COALESCE($5, batch), updated_at = now()
     WHERE id = $6 RETURNING ${ITEM_COLUMNS}`,
    [qty, avg, last, setExp, change > 0 ? opts.batch || null : null, itemId]
  );
  await db.query(
    `INSERT INTO stock_movements (item_id, item_name, change, qty_after, reason, note, username,
       unit_cost, value, department, ref_type, ref_id, batch, exp)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      itemId, before.name, change, qty, opts.reason || (change > 0 ? "in" : "out"), opts.note || null,
      opts.username || null, unitCost, round2(change * unitCost), opts.department || null,
      opts.refType || null, opts.refId || null, opts.batch || null, opts.exp || null,
    ]
  );
  return rows[0];
}

module.exports = { moveStock, WASTE_REASONS, OUT_REASONS, IN_REASONS, ALL_REASONS, ITEM_COLUMNS };
