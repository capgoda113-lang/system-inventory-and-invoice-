// Imports a JSON backup ({ "items": [ { cat, name, unit, qty, min, exp } ] }).
// Items are matched by category + name: existing ones are updated, new ones are added.
// Usage: npm run import -- path/to/ccrow-backup.json
const fs = require("fs");
const { pool, withTransaction } = require("../db");

async function main() {
  const file = process.argv[2] || process.env.BACKUP_FILE;
  if (!file) throw new Error("Pass the backup file: npm run import -- ccrow-backup.json");

  const backup = JSON.parse(fs.readFileSync(file, "utf8"));
  const items = Array.isArray(backup) ? backup : backup.items;
  if (!Array.isArray(items)) throw new Error("The file has no items list");
  console.log(`Found ${items.length} items in ${file}.`);

  let created = 0;
  let updated = 0;
  await withTransaction(async (db) => {
    for (const item of items) {
      const name = String(item.name || "").trim();
      if (!name) continue;
      const { rows } = await db.query(
        `INSERT INTO items (cat, name, unit, qty, min, exp)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (lower(cat), lower(name))
         DO UPDATE SET unit = EXCLUDED.unit, qty = EXCLUDED.qty, min = EXCLUDED.min,
                       exp = EXCLUDED.exp, updated_at = now()
         RETURNING (xmax = 0) AS inserted`,
        [
          String(item.cat || "Others").trim(),
          name,
          item.unit || "pcs",
          Math.max(0, Number(item.qty) || 0),
          Math.max(0, Number(item.min ?? 5) || 0),
          item.exp || null,
        ]
      );
      rows[0].inserted ? created++ : updated++;
    }
  });
  console.log(`Done: ${created} added, ${updated} updated.`);
}

main()
  .catch((err) => {
    console.error("Import failed:", err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
