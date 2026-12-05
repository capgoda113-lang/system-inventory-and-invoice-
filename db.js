require("dotenv").config({ quiet: true });

const { Pool, types } = require("pg");

// Return NUMERIC columns as JS numbers and DATE columns as plain YYYY-MM-DD strings.
types.setTypeParser(types.builtins.NUMERIC, (v) => (v === null ? null : Number(v)));
types.setTypeParser(types.builtins.DATE, (v) => v);

if (!process.env.DATABASE_URL) {
  console.error(
    "DATABASE_URL is not set. Copy .env.example to .env and fill in your Postgres/Supabase connection string."
  );
  process.exit(1);
}

function sslOption(url) {
  const flag = (process.env.DATABASE_SSL || "").toLowerCase();
  if (flag === "true") return { rejectUnauthorized: false };
  if (flag === "false") return false;
  // Supabase (and most hosted Postgres) requires SSL; local databases usually don't.
  return /supabase\.(co|com)|sslmode=require/.test(url) ? { rejectUnauthorized: false } : false;
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: sslOption(process.env.DATABASE_URL),
  max: Number(process.env.DATABASE_POOL_SIZE) || 5,
});

async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, withTransaction };
