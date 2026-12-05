require("dotenv").config({ quiet: true });

const path = require("path");
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { pool, withTransaction } = require("./db");

const PORT = Number(process.env.PORT) || 3000;
const JWT_SECRET = process.env.JWT_SECRET;
const TOKEN_TTL = process.env.TOKEN_TTL || "12h";
const EXPIRY_WARNING_DAYS = Number(process.env.EXPIRY_WARNING_DAYS) || 14;

if (!JWT_SECRET || JWT_SECRET.length < 16) {
  console.error("JWT_SECRET must be set in .env (at least 16 characters).");
  process.exit(1);
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "5mb" }));
app.use(express.static(path.join(__dirname, "public")));

// ---------- helpers ----------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const text = (v) => (typeof v === "string" ? v.trim() : "");

function parseNumber(value, field, { required = false, allowNegative = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new HttpError(400, `${field} is required`);
    return undefined;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) throw new HttpError(400, `${field} must be a number`);
  if (!allowNegative && n < 0) throw new HttpError(400, `${field} cannot be negative`);
  return Math.round(n * 100) / 100;
}

function parseDate(value) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new HttpError(400, "exp must be a date in YYYY-MM-DD format");
  }
  return value;
}

function itemInput(body, { partial = false } = {}) {
  const item = {
    cat: body.cat === undefined ? undefined : text(body.cat),
    name: body.name === undefined ? undefined : text(body.name),
    unit: body.unit === undefined ? undefined : text(body.unit) || "pcs",
    qty: parseNumber(body.qty, "qty"),
    min: parseNumber(body.min, "min"),
    exp: parseDate(body.exp),
  };
  if (!partial || item.name !== undefined) {
    if (!item.name) throw new HttpError(400, "name is required");
  }
  if (!partial || item.cat !== undefined) {
    if (!item.cat) item.cat = "Others";
  }
  return item;
}

function uniqueViolation(err) {
  if (err.code === "23505") return new HttpError(409, "An item with that name already exists in this category");
  return err;
}

// ---------- auth ----------

function signToken(user) {
  return jwt.sign({ sub: user.id, username: user.username, role: user.role }, JWT_SECRET, {
    expiresIn: TOKEN_TTL,
  });
}

function requireAuth(req, res, next) {
  const header = req.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return next(new HttpError(401, "Please log in"));
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    next(new HttpError(401, "Session expired, please log in again"));
  }
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== "admin") return next(new HttpError(403, "Admin access required"));
  next();
}

app.get("/api/health", async (req, res) => {
  let database = "ok";
  try {
    await pool.query("SELECT 1");
  } catch {
    database = "unreachable";
  }
  res.status(database === "ok" ? 200 : 503).json({
    status: database === "ok" ? "ok" : "degraded",
    database,
    message: "CCROW Inventory System is running",
  });
});

app.post("/api/auth/login", async (req, res) => {
  const username = text(req.body?.username).toLowerCase();
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!username || !password) throw new HttpError(400, "Username and password are required");

  const { rows } = await pool.query("SELECT * FROM users WHERE username = $1", [username]);
  const user = rows[0];
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    throw new HttpError(401, "Wrong username or password");
  }
  res.json({ token: signToken(user), user: { id: user.id, username: user.username, role: user.role } });
});

app.get("/api/auth/me", requireAuth, (req, res) => {
  res.json({ user: { id: req.user.sub, username: req.user.username, role: req.user.role } });
});

app.post("/api/auth/password", requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof newPassword !== "string" || newPassword.length < 6) {
    throw new HttpError(400, "New password must be at least 6 characters");
  }
  const { rows } = await pool.query("SELECT password_hash FROM users WHERE id = $1", [req.user.sub]);
  if (!rows[0] || !(await bcrypt.compare(String(currentPassword || ""), rows[0].password_hash))) {
    throw new HttpError(400, "Current password is wrong");
  }
  await pool.query("UPDATE users SET password_hash = $1 WHERE id = $2", [
    await bcrypt.hash(newPassword, 10),
    req.user.sub,
  ]);
  res.json({ ok: true });
});

// Everything below needs a logged-in user.
app.use("/api", requireAuth);

app.param("id", (req, res, next, value) => {
  if (!/^\d+$/.test(value)) return next(new HttpError(404, "Not found"));
  next();
});

// ---------- items ----------

app.get("/api/items", async (req, res) => {
  const { rows } = await pool.query(
    "SELECT id, cat, name, unit, qty, min, exp, updated_at FROM items ORDER BY cat, name"
  );
  res.json(rows);
});

app.get("/api/summary", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT
       count(*)::int                                              AS total,
       count(*) FILTER (WHERE qty = 0)::int                       AS out_of_stock,
       count(*) FILTER (WHERE qty > 0 AND qty <= min)::int        AS low_stock,
       count(*) FILTER (WHERE exp IS NOT NULL AND exp < current_date)::int AS expired,
       count(*) FILTER (WHERE exp IS NOT NULL AND exp >= current_date
                          AND exp <= current_date + $1::int)::int AS expiring_soon,
       count(DISTINCT cat)::int                                   AS categories
     FROM items`,
    [EXPIRY_WARNING_DAYS]
  );
  res.json({ ...rows[0], expiry_warning_days: EXPIRY_WARNING_DAYS });
});

app.post("/api/items", requireAdmin, async (req, res) => {
  const item = itemInput(req.body || {});
  const created = await withTransaction(async (db) => {
    const { rows } = await db
      .query(
        `INSERT INTO items (cat, name, unit, qty, min, exp)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, cat, name, unit, qty, min, exp, updated_at`,
        [item.cat, item.name, item.unit || "pcs", item.qty ?? 0, item.min ?? 5, item.exp ?? null]
      )
      .catch((e) => Promise.reject(uniqueViolation(e)));
    const row = rows[0];
    if (row.qty > 0) {
      await logMovement(db, row, row.qty, "initial", "Item created", req.user.username);
    }
    return row;
  });
  res.status(201).json(created);
});

app.put("/api/items/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const item = itemInput(req.body || {}, { partial: true });

  const updated = await withTransaction(async (db) => {
    const { rows: found } = await db.query("SELECT * FROM items WHERE id = $1 FOR UPDATE", [id]);
    const before = found[0];
    if (!before) throw new HttpError(404, "Item not found");

    const next = {
      cat: item.cat ?? before.cat,
      name: item.name ?? before.name,
      unit: item.unit ?? before.unit,
      qty: item.qty ?? before.qty,
      min: item.min ?? before.min,
      exp: item.exp === undefined ? before.exp : item.exp,
    };
    const { rows } = await db
      .query(
        `UPDATE items SET cat=$1, name=$2, unit=$3, qty=$4, min=$5, exp=$6, updated_at=now()
         WHERE id=$7 RETURNING id, cat, name, unit, qty, min, exp, updated_at`,
        [next.cat, next.name, next.unit, next.qty, next.min, next.exp, id]
      )
      .catch((e) => Promise.reject(uniqueViolation(e)));
    const row = rows[0];
    const diff = row.qty - before.qty;
    if (diff !== 0) await logMovement(db, row, diff, "correction", "Edited quantity", req.user.username);
    return row;
  });
  res.json(updated);
});

app.delete("/api/items/:id", requireAdmin, async (req, res) => {
  const { rowCount } = await pool.query("DELETE FROM items WHERE id = $1", [Number(req.params.id)]);
  if (!rowCount) throw new HttpError(404, "Item not found");
  res.status(204).end();
});

const REASONS = ["in", "out", "waste", "correction", "adjust"];

// Stock in / out. `change` is positive to add stock, negative to remove it.
app.post("/api/items/:id/adjust", async (req, res) => {
  const id = Number(req.params.id);
  const change = parseNumber(req.body?.change, "change", { required: true, allowNegative: true });
  if (change === 0) throw new HttpError(400, "change cannot be zero");
  const reason = REASONS.includes(req.body?.reason) ? req.body.reason : change > 0 ? "in" : "out";
  const note = text(req.body?.note) || null;

  const updated = await withTransaction(async (db) => {
    const { rows: found } = await db.query("SELECT * FROM items WHERE id = $1 FOR UPDATE", [id]);
    const before = found[0];
    if (!before) throw new HttpError(404, "Item not found");
    const qty = Math.round((before.qty + change) * 100) / 100;
    if (qty < 0) {
      throw new HttpError(400, `Only ${before.qty} ${before.unit} of ${before.name} in stock`);
    }
    const { rows } = await db.query(
      `UPDATE items SET qty = $1, updated_at = now() WHERE id = $2
       RETURNING id, cat, name, unit, qty, min, exp, updated_at`,
      [qty, id]
    );
    await logMovement(db, rows[0], change, reason, note, req.user.username);
    return rows[0];
  });
  res.json(updated);
});

function logMovement(db, item, change, reason, note, username) {
  return db.query(
    `INSERT INTO stock_movements (item_id, item_name, change, qty_after, reason, note, username)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [item.id, item.name, change, item.qty, reason, note, username]
  );
}

// ---------- history ----------

app.get("/api/movements", async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const params = [limit];
  let where = "";
  if (req.query.item_id) {
    params.push(Number(req.query.item_id));
    where = "WHERE item_id = $2";
  }
  const { rows } = await pool.query(
    `SELECT id, item_id, item_name, change, qty_after, reason, note, username, created_at
     FROM stock_movements ${where} ORDER BY created_at DESC, id DESC LIMIT $1`,
    params
  );
  res.json(rows);
});

// ---------- backup ----------

app.get("/api/export", async (req, res) => {
  const { rows } = await pool.query("SELECT cat, name, unit, qty, min, exp FROM items ORDER BY cat, name");
  const date = new Date().toISOString().slice(0, 10);
  res.set("Content-Disposition", `attachment; filename="ccrow-backup-${date}.json"`);
  res.json({ exported_at: new Date().toISOString(), items: rows });
});

// Import a backup: items are matched by category + name; existing ones are updated.
app.post("/api/import", requireAdmin, async (req, res) => {
  const list = Array.isArray(req.body?.items) ? req.body.items : null;
  if (!list) throw new HttpError(400, "Backup must contain an items array");

  const result = await withTransaction(async (db) => {
    let created = 0;
    let updated = 0;
    for (const raw of list) {
      const item = itemInput({
        cat: raw.cat,
        name: raw.name,
        unit: raw.unit || "pcs",
        qty: raw.qty ?? 0,
        min: raw.min ?? 5,
        exp: raw.exp || null,
      });
      const { rows } = await db.query(
        `INSERT INTO items (cat, name, unit, qty, min, exp)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (lower(cat), lower(name))
         DO UPDATE SET unit = EXCLUDED.unit, qty = EXCLUDED.qty, min = EXCLUDED.min,
                       exp = EXCLUDED.exp, updated_at = now()
         RETURNING (xmax = 0) AS inserted`,
        [item.cat, item.name, item.unit, item.qty ?? 0, item.min ?? 5, item.exp]
      );
      rows[0].inserted ? created++ : updated++;
    }
    return { created, updated };
  });
  res.json(result);
});

// ---------- users (admin) ----------

app.get("/api/users", requireAdmin, async (req, res) => {
  const { rows } = await pool.query("SELECT id, username, role, created_at FROM users ORDER BY username");
  res.json(rows);
});

app.post("/api/users", requireAdmin, async (req, res) => {
  const username = text(req.body?.username).toLowerCase();
  const password = req.body?.password;
  const role = req.body?.role === "admin" ? "admin" : "staff";
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
    throw new HttpError(400, "Username must be 3-32 letters, numbers, dots, dashes or underscores");
  }
  if (typeof password !== "string" || password.length < 6) {
    throw new HttpError(400, "Password must be at least 6 characters");
  }
  try {
    const { rows } = await pool.query(
      "INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3) RETURNING id, username, role, created_at",
      [username, await bcrypt.hash(password, 10), role]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === "23505") throw new HttpError(409, "That username is taken");
    throw err;
  }
});

app.delete("/api/users/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.sub) throw new HttpError(400, "You cannot delete your own account");
  const { rowCount } = await pool.query("DELETE FROM users WHERE id = $1", [id]);
  if (!rowCount) throw new HttpError(404, "User not found");
  res.status(204).end();
});

// ---------- fallbacks ----------

app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));

// Express 5 forwards rejected promises from async handlers here.
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") err = new HttpError(400, "Invalid JSON body");
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? "Something went wrong on the server" : err.message });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`CCROW Inventory System running on http://localhost:${PORT}`);
  });
}

module.exports = app;
