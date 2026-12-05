// End-to-end API tests. They need a throwaway Postgres database:
//   TEST_DATABASE_URL=postgresql://localhost/ccrow_test npm test
// WARNING: the tests wipe the whole public schema of that database.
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
const { pool, migrate } = require("../db");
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
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  // Build the database the way the live one was built (old schema + seed), then upgrade it.
  await pool.query(fs.readFileSync(path.join(__dirname, "..", "database", "schema.sql"), "utf8"));
  await pool.query(fs.readFileSync(path.join(__dirname, "..", "database", "seed-items.sql"), "utf8"));
  await migrate({ log: () => {} });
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

test("item create, duplicate, edit, archive", async () => {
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
  const active = (await call("GET", "/items", { token: adminToken })).data;
  assert.ok(!active.some((i) => i.id === c.data.id), "archived item is hidden");
  const archived = (await call("GET", "/items?archived=1", { token: adminToken })).data;
  assert.ok(archived.some((i) => i.id === c.data.id), "archived item is listed under archived");
  assert.equal((await call("POST", `/items/${c.data.id}/restore`, { token: adminToken })).status, 200);
  assert.equal((await call("DELETE", `/items/${c.data.id}`, { token: adminToken })).status, 204);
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
  const hist = (await call("GET", "/movements?limit=5", { token: adminToken })).data;
  assert.ok(hist.some((m) => m.note === "Backup import"), "import quantity changes are logged");
});

test("users cannot delete themselves", async () => {
  const me = (await call("GET", "/auth/me", { token: adminToken })).data.user;
  assert.equal((await call("DELETE", `/users/${me.id}`, { token: adminToken })).status, 400);
});

// ---------- stage 1: roles, suppliers, costing, counts, invoices, payments, reports ----------

async function login(username, password) {
  return (await call("POST", "/auth/login", { body: { username, password } })).data.token;
}

let kitchenToken, storeToken, financeToken, supplierId, butterId;

test("roles: new roles can be created and permissions are enforced", async () => {
  for (const [u, role] of [["kit", "kitchen"], ["store", "storekeeper"], ["fin", "finance"]]) {
    assert.equal((await call("POST", "/users", { token: adminToken, body: { username: u, password: "pass123", role } })).status, 201);
  }
  kitchenToken = await login("kit", "pass123");
  storeToken = await login("store", "pass123");
  financeToken = await login("fin", "pass123");
  const me = (await call("GET", "/auth/me", { token: kitchenToken })).data.user;
  assert.equal(me.role, "kitchen");
  assert.ok(me.permissions.includes("stock.move"));
  assert.ok(!me.permissions.includes("costs.view"));
  assert.equal((await call("GET", "/invoices", { token: kitchenToken })).status, 403);
  assert.equal((await call("GET", "/dashboard", { token: kitchenToken })).status, 403);
  assert.equal((await call("GET", "/audit", { token: kitchenToken })).status, 403);
  const items = (await call("GET", "/items", { token: kitchenToken })).data;
  assert.equal(items[0].avg_cost, undefined, "kitchen staff do not see costs");
});

test("suppliers: create, bank details only for finance/owner", async () => {
  const r = await call("POST", "/suppliers", {
    token: financeToken,
    body: { name: "Bangkok Foods Sdn Bhd", payment_terms_days: 30, bank_details: "Maybank 123" },
  });
  assert.equal(r.status, 201);
  supplierId = r.data.id;
  assert.equal(r.data.bank_details, "Maybank 123");
  const asStore = (await call("GET", `/suppliers/${supplierId}`, { token: storeToken })).data;
  assert.equal(asStore.bank_details, undefined);
  assert.equal((await call("POST", "/suppliers", { token: adminToken, body: { name: "bangkok foods sdn bhd" } })).status, 409);
});

test("costing: weighted average cost on stock in, waste is valued", async () => {
  const c = await call("POST", "/items", {
    token: storeToken,
    body: { cat: "Dairies", name: "Butter", unit: "block", qty: 10, min: 2, avg_cost: 5, supplier_id: supplierId, units_per_purchase: 20 },
  });
  assert.equal(c.status, 201);
  butterId = c.data.id;
  assert.equal(c.data.qty, 10);
  const r = await call("POST", `/items/${butterId}/adjust`, { token: storeToken, body: { change: 10, reason: "in", unit_cost: 7 } });
  assert.equal(r.data.avg_cost, 6);
  assert.equal(r.data.last_cost, 7);
  const w = await call("POST", `/items/${butterId}/adjust`, { token: kitchenToken, body: { change: -2, reason: "spoilage", note: "left out" } });
  assert.equal(w.status, 200);
  const bad = await call("POST", `/items/${butterId}/adjust`, { token: kitchenToken, body: { change: 2, reason: "spoilage" } });
  assert.equal(bad.status, 400);
  const hist = (await call("GET", `/movements?item_id=${butterId}`, { token: adminToken })).data;
  assert.equal(hist[0].reason, "spoilage");
  assert.equal(hist[0].value, -12);
});

test("stock count: blind count, submit, approve posts the variance", async () => {
  const c = await call("POST", "/counts", { token: storeToken, body: { category: "Dairies", blind: true } });
  assert.equal(c.status, 201);
  let sheet = (await call("GET", `/counts/${c.data.id}`, { token: storeToken })).data;
  assert.equal(sheet.hide_expected, true);
  assert.equal(sheet.lines[0].expected, undefined, "blind count hides expected qty");
  assert.equal((await call("POST", `/counts/${c.data.id}/submit`, { token: storeToken })).status, 400, "all lines must be counted");
  const lines = sheet.lines.map((l) => ({ id: l.id, counted: l.item_id === butterId ? 15 : 0, reason: l.item_id === butterId ? "found short" : "" }));
  const all = (await call("GET", "/items", { token: adminToken })).data.filter((i) => i.cat === "Dairies");
  for (const ln of lines) {
    const line = sheet.lines.find((x) => x.id === ln.id);
    if (line.item_id !== butterId) ln.counted = all.find((i) => i.id === line.item_id).qty;
  }
  await call("PUT", `/counts/${c.data.id}`, { token: storeToken, body: { lines } });
  assert.equal((await call("POST", `/counts/${c.data.id}/submit`, { token: storeToken })).status, 200);
  assert.equal((await call("POST", `/counts/${c.data.id}/approve`, { token: storeToken })).status, 403, "storekeeper cannot approve");
  sheet = (await call("GET", `/counts/${c.data.id}`, { token: adminToken })).data;
  const butterLine = sheet.lines.find((l) => l.item_id === butterId);
  assert.equal(butterLine.variance, -3);
  assert.equal(butterLine.variance_value, -18);
  const ap = await call("POST", `/counts/${c.data.id}/approve`, { token: adminToken });
  assert.equal(ap.status, 200);
  assert.equal(ap.data.adjusted, 1);
  const butter = (await call("GET", "/items", { token: adminToken })).data.find((i) => i.id === butterId);
  assert.equal(butter.qty, 15);
});

let invoiceId;

test("invoice: upload, review, duplicate check, approve posts stock and cost", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b40000000049454e44ae426082", "hex");
  const up = await fetch(base + "/documents", {
    method: "POST",
    headers: { Authorization: `Bearer ${storeToken}`, "Content-Type": "image/png", "X-Filename": "inv%201.png" },
    body: png,
  });
  assert.equal(up.status, 201);
  const doc = await up.json();
  assert.equal(doc.filename, "inv 1.png");
  const bad = await fetch(base + "/documents", { method: "POST", headers: { Authorization: `Bearer ${storeToken}`, "Content-Type": "text/plain" }, body: "hi" });
  assert.equal(bad.status, 400);

  const match = await call("POST", "/invoices/match-lines", { token: storeToken, body: { supplier_id: supplierId, descriptions: ["BUTTER UNSALTED 250G", "Delivery charge"] } });
  assert.equal(match.data[0].item_id, butterId);
  assert.equal(match.data[1], null);

  const create = await call("POST", "/invoices", {
    token: storeToken,
    body: {
      kind: "invoice", supplier_id: supplierId, invoice_no: "INV-1001", invoice_date: "2026-12-01", category: "Ingredients",
      subtotal: 170, tax: 0, total: 170, receive_stock: true, document_ids: [doc.id], ocr_confidence: 82.5,
      lines: [
        { description: "Butter unsalted 250g", item_id: butterId, qty: 1, unit: "ctn", unit_price: 160 },
        { description: "Delivery charge", qty: 1, unit_price: 10 },
      ],
    },
  });
  assert.equal(create.status, 201);
  invoiceId = create.data.id;
  assert.equal(create.data.status, "review");
  assert.equal(create.data.due_date, "2026-12-31", "due date comes from supplier terms");
  assert.equal(create.data.lines[0].effective_stock_qty, 20, "1 carton = 20 blocks");
  assert.equal(create.data.lines[0].cost_per_stock_unit, 8);
  assert.ok(create.data.lines[0].price_flag, "price rise vs last cost is flagged");
  assert.equal(create.data.documents.length, 1);

  // A second copy of the same invoice is caught.
  const dup = await call("POST", "/invoices", { token: storeToken, body: { supplier_id: supplierId, invoice_no: "inv-1001 ", invoice_date: "2026-12-01", total: 170 } });
  assert.equal(dup.data.duplicates[0].id, invoiceId);

  assert.equal((await call("POST", `/invoices/${invoiceId}/approve`, { token: storeToken })).status, 403);
  assert.equal((await call("POST", `/invoices/${invoiceId}/submit`, { token: storeToken })).data.status, "pending_approval");
  const blocked = await call("POST", `/invoices/${invoiceId}/approve`, { token: financeToken });
  assert.equal(blocked.status, 409, "possible duplicate blocks approval");
  assert.equal((await call("POST", `/invoices/${dup.data.id}/reject`, { token: financeToken, body: { reason: "duplicate" } })).status, 200);
  const ok = await call("POST", `/invoices/${invoiceId}/approve`, { token: financeToken });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.status, "posted");
  assert.equal(ok.data.payment_status, "unpaid");
  const butter = (await call("GET", "/items", { token: adminToken })).data.find((i) => i.id === butterId);
  assert.equal(butter.qty, 35);
  assert.equal(butter.last_cost, 8);
  assert.equal(butter.avg_cost, 7.1429);
  assert.equal((await call("POST", `/invoices/${invoiceId}/approve`, { token: financeToken })).status, 400, "cannot post twice");
  const locked = await call("PUT", `/invoices/${invoiceId}`, { token: financeToken, body: { lines: [] } });
  assert.equal(locked.status, 400);
});

test("payments: partial, overpay blocked, void needs payments removed and reverses stock", async () => {
  assert.equal((await call("POST", `/invoices/${invoiceId}/payments`, { token: storeToken, body: { amount: 10 } })).status, 403);
  const p1 = await call("POST", `/invoices/${invoiceId}/payments`, { token: financeToken, body: { amount: 100, method: "bank_transfer", paid_on: "2026-12-02" } });
  assert.equal(p1.status, 201);
  assert.equal(p1.data.payment_status, "partial");
  assert.equal(p1.data.balance, 70);
  assert.equal((await call("POST", `/invoices/${invoiceId}/payments`, { token: financeToken, body: { amount: 71 } })).status, 400);
  const dash = (await call("GET", "/dashboard", { token: financeToken })).data;
  assert.equal(dash.unpaid_total, 70);
  assert.equal(dash.overdue_count, 0);

  assert.equal((await call("POST", `/invoices/${invoiceId}/void`, { token: financeToken, body: { reason: "wrong" } })).status, 400);
  await call("DELETE", `/payments/${p1.data.payments[0].id}`, { token: financeToken });
  const v = await call("POST", `/invoices/${invoiceId}/void`, { token: financeToken, body: { reason: "entered twice" } });
  assert.equal(v.status, 200);
  assert.equal(v.data.status, "void");
  const butter = (await call("GET", "/items", { token: adminToken })).data.find((i) => i.id === butterId);
  assert.equal(butter.qty, 15, "void reverses the stock receipt");
});

test("receipt kind is marked paid on approval", async () => {
  const r = await call("POST", "/invoices", {
    token: financeToken,
    body: { kind: "receipt", supplier_name: "Pasar", invoice_date: "2026-12-03", total: 25.5, category: "Ingredients", paid_method: "cash" },
  });
  const a = await call("POST", `/invoices/${r.data.id}/approve`, { token: financeToken });
  assert.equal(a.status, 200);
  assert.equal(a.data.payment_status, "paid");
  assert.equal(a.data.payments[0].method, "cash");
});

test("reports all run and respect permissions", async () => {
  const list = (await call("GET", "/reports", { token: adminToken })).data;
  assert.ok(list.length >= 14);
  for (const r of list) {
    const res = await call("GET", `/reports/${r.key}?from=2026-01-01&to=2026-12-31`, { token: adminToken });
    assert.equal(res.status, 200, r.key);
    assert.ok(Array.isArray(res.data.rows), r.key);
  }
  const exp = (await call("GET", "/reports/expenses_by_category?from=2026-12-01&to=2026-12-31", { token: adminToken })).data;
  assert.equal(exp.totals.total, 25.5);
  assert.equal((await call("GET", "/reports/stock_on_hand", { token: kitchenToken })).status, 403);
  const kitchenList = (await call("GET", "/reports", { token: kitchenToken })).data;
  assert.equal(kitchenList.length, 0);
});

test("audit log records sensitive actions; switched-off users are locked out", async () => {
  const log = (await call("GET", "/audit?limit=500", { token: adminToken })).data;
  const actions = new Set(log.map((l) => l.action));
  for (const a of ["login", "invoice.approve", "invoice.void", "payment.create", "payment.delete", "count.approve", "supplier.create", "user.create"]) {
    assert.ok(actions.has(a), a);
  }
  const users = (await call("GET", "/users", { token: adminToken })).data;
  const kit = users.find((u) => u.username === "kit");
  await call("PUT", `/users/${kit.id}`, { token: adminToken, body: { active: false } });
  assert.equal((await call("GET", "/items", { token: kitchenToken })).status, 401);
  assert.equal((await call("POST", "/auth/login", { body: { username: "kit", password: "pass123" } })).status, 401);
  const settings = await call("PUT", "/settings", { token: adminToken, body: { company_name: "Cheevit Cheeva Test" } });
  assert.equal(settings.data.company_name, "Cheevit Cheeva Test");
  assert.equal((await call("PUT", "/settings", { token: financeToken, body: { company_name: "x" } })).status, 403);
});
