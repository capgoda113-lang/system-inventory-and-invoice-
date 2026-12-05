// Loads the starting stock list in database/seed-items.sql.
// Items that already exist (same category + name) are left untouched.
// Usage: npm run db:seed
const fs = require("fs");
const path = require("path");
const { pool } = require("../db");

async function main() {
  const sql = fs.readFileSync(path.join(__dirname, "..", "database", "seed-items.sql"), "utf8");
  const before = (await pool.query("SELECT count(*)::int AS n FROM items")).rows[0].n;
  await pool.query(sql);
  const after = (await pool.query("SELECT count(*)::int AS n FROM items")).rows[0].n;
  console.log(`Added ${after - before} items (${after} in total).`);
}

main()
  .catch((err) => {
    console.error("Seeding failed:", err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
