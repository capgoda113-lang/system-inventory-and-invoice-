// End-to-end API tests. They need a throwaway Postgres database:
//   TEST_DATABASE_URL=postgresql://localhost/ccrow_test npm test
// WARNING: the tests wipe the items, users and stock_movements tables.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  test("API tests (skipped: set TEST_DATABASE_URL)", { skip: true }, () => {});
  return;
}
process.env.DATABASE_URL = url;
process.env.JWT_SECRET = "test-secret-at-least-16-chars";

const bcrypt = require("bcryptjs");
const { pool } = require("../db");
const app = require("../server");

let server, base, adminToken, staffToken;

async function call(method, p, { token, body } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json();
  return { status: res.status, data };
}

before(async () => {
  await pool.query("DROP TABLE IF EXISTS stock_movements, items, users CASCADE");
  await pool.query(fs.readFileSync(path.join(__dirname, "..", "database", "schema.sql"), "utf8"));
  await pool.query(fs.readFileSync(path.join(__dirname, "..", "database", "seed-items.sql"), "utf8"));
  await pool.query("INSERT INTO users (username, password_hash, role) VALUES ('boss', $1, 'admin')", [
    await bcrypt.hash("secret1", 4),
  ]);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  server?.close();
  await pool.end();
});

test("health check reports the database", async () => {
  const r = await call("GET", "/health");
  assert.equal(r.status, 200);
  assert.equal(r.data.database, "ok");
});

test("login rejects bad passwords and protects the API", async () => {
  assert.equal((await call("POST", "/auth/login", { body: { username: "boss", password: "nope" } })).status, 401);
  assert.equal((await call("GET", "/items")).status, 401);
  const r = await call("POST", "/auth/login", { body: { username: "BOSS", password: "secret1" } });
  assert.equal(r.status, 200);
  adminToken = r.data.token;
});

test("seed data loads and summary counts it", async () => {
  const items = await call("GET", "/items", { token: adminToken });
  assert.equal(items.data.length, 50);
  const s = (await call("GET", "/summary", { token: adminToken })).data;
  assert.equal(s.total, 50);
  assert.equal(s.out_of_stock, 4);
});

test("admin creates staff; staff can adjust stock but not edit items", async () => {
  const u = await call("POST", "/users", { token: adminToken, body: { username: "anna", password: "pass123" } });
  assert.equal(u.status, 201);
  staffToken = (await call("POST", "/auth/login", { body: { username: "anna", password: "pass123" } })).data.token;

  const item = (await call("GET", "/items", { token: staffToken })).data.find((i) => i.name === "Sticky Rice");
  const r = await call("POST", `/items/${item.id}/adjust`, { token: staffToken, body: { change: -2, note: "used" } });
  assert.equal(r.status, 200);
  assert.equal(r.data.qty, 5);

  const tooMuch = await call("POST", `/items/${item.id}/adjust`, { token: staffToken, body: { change: -99 } });
  assert.equal(tooMuch.status, 400);

  assert.equal((await call("POST", "/items", { token: staffToken, body: { name: "X" } })).status, 403);
  assert.equal((await call("DELETE", `/items/${item.id}`, { token: staffToken })).status, 403);

  const hist = (await call("GET", "/movements", { token: adminToken })).data;
  assert.equal(hist[0].change, -2);
  assert.equal(hist[0].username, "anna");
});

test("item create, duplicate, edit, delete", async () => {
  const c = await call("POST", "/items", {
    token: adminToken,
    body: { cat: "Powder", name: "Cocoa Powder", qty: 3, min: 2, exp: "2027-01-31" },
  });
  assert.equal(c.status, 201);
  assert.equal(c.data.exp, "2027-01-31");
  const dup = await call("POST", "/items", { token: adminToken, body: { cat: "powder", name: "cocoa powder" } });
  assert.equal(dup.status, 409);
  const bad = await call("POST", "/items", { token: adminToken, body: { name: "Y", exp: "31/01/2027" } });
  assert.equal(bad.status, 400);
  const e = await call("PUT", `/items/${c.data.id}`, { token: adminToken, body: { qty: 10, exp: null } });
  assert.equal(e.data.qty, 10);
  assert.equal(e.data.exp, null);
  assert.equal((await call("DELETE", `/items/${c.data.id}`, { token: adminToken })).status, 204);
  assert.equal((await call("PUT", `/items/${c.data.id}`, { token: adminToken, body: {} })).status, 404);
  assert.equal((await call("GET", "/items/abc/adjust", { token: adminToken })).status, 404);
});

test("export then import round-trips and updates existing items", async () => {
  const exp = (await call("GET", "/export", { token: adminToken })).data;
  exp.items[0].qty = 999;
  exp.items.push({ cat: "Others", name: "New Thing", qty: 1 });
  const r = await call("POST", "/import", { token: adminToken, body: exp });
  assert.deepEqual(r.data, { created: 1, updated: 50 });
  const items = (await call("GET", "/items", { token: adminToken })).data;
  assert.equal(items.length, 51);
});

test("users cannot delete themselves", async () => {
  const me = (await call("GET", "/auth/me", { token: adminToken })).data.user;
  assert.equal((await call("DELETE", `/users/${me.id}`, { token: adminToken })).status, 400);
});
