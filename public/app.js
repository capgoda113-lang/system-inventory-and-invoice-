"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  token: localStorage.getItem("ccrow.token"),
  user: null,
  items: [],
  summary: null,
};

// ---------- API ----------

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && path !== "/auth/login") {
    logout();
    throw new Error("Please log in again");
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------- utilities ----------

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const fmtNum = (n) => Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 });

function fmtDate(d) {
  if (!d) return "";
  const date = new Date(d.length === 10 ? `${d}T00:00:00` : d);
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function fmtDateTime(d) {
  return new Date(d).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function daysUntil(dateStr) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((new Date(`${dateStr}T00:00:00`) - today) / 86400000);
}

function itemStatus(item) {
  const warnDays = state.summary?.expiry_warning_days ?? 14;
  const flags = [];
  if (item.qty <= 0) flags.push({ key: "out", cls: "bad", text: "Out of stock" });
  else if (item.qty <= item.min) flags.push({ key: "low", cls: "warn", text: "Low stock" });
  if (item.exp) {
    const d = daysUntil(item.exp);
    if (d < 0) flags.push({ key: "expiring", cls: "bad", text: "Expired" });
    else if (d <= warnDays) flags.push({ key: "expiring", cls: "warn", text: d === 0 ? "Expires today" : `Expires in ${d}d` });
  }
  if (!flags.length) flags.push({ key: "ok", cls: "ok", text: "OK" });
  return flags;
}

let toastTimer;
function toast(message, isError = false) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.toggle("error", isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), isError ? 5000 : 2500);
}

function showFormError(form, message) {
  const el = $(".error", form);
  el.textContent = message || "";
  el.hidden = !message;
}

const isAdmin = () => state.user?.role === "admin";

// ---------- auth ----------

function logout() {
  state.token = null;
  state.user = null;
  localStorage.removeItem("ccrow.token");
  $("#app-view").hidden = true;
  $("#login-view").hidden = false;
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const err = $("#login-error");
  err.hidden = true;
  try {
    const { token, user } = await api("/auth/login", {
      method: "POST",
      body: { username: form.username.value, password: form.password.value },
    });
    state.token = token;
    localStorage.setItem("ccrow.token", token);
    form.reset();
    enterApp(user);
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
  }
});

$("#logout").addEventListener("click", logout);

$("#change-password").addEventListener("click", () => {
  const form = $("#password-form");
  form.reset();
  showFormError(form, "");
  $("#password-dialog").showModal();
});

$("#password-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  try {
    await api("/auth/password", {
      method: "POST",
      body: { currentPassword: form.currentPassword.value, newPassword: form.newPassword.value },
    });
    $("#password-dialog").close();
    toast("Password changed");
  } catch (ex) {
    showFormError(form, ex.message);
  }
});

function enterApp(user) {
  state.user = user;
  $("#whoami").textContent = `${user.username} (${user.role})`;
  $$(".admin-only").forEach((el) => (el.hidden = !isAdmin()));
  $("#login-view").hidden = true;
  $("#app-view").hidden = false;
  switchTab("stock");
}

// ---------- tabs ----------

function switchTab(name) {
  $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  $$(".tab-panel").forEach((p) => (p.hidden = p.id !== `tab-${name}`));
  if (name === "stock") loadItems();
  if (name === "history") loadHistory();
  if (name === "users") loadUsers();
}

$$(".tab").forEach((t) => t.addEventListener("click", () => switchTab(t.dataset.tab)));

// ---------- stock ----------

async function loadItems() {
  try {
    const [items, summary] = await Promise.all([api("/items"), api("/summary")]);
    state.items = items;
    state.summary = summary;
    renderSummary();
    renderCategories();
    renderItems();
  } catch (ex) {
    toast(ex.message, true);
  }
}

function renderSummary() {
  const s = state.summary;
  const tiles = [
    { label: "Items", value: s.total, filter: "" },
    { label: "Out of stock", value: s.out_of_stock, filter: "out", cls: s.out_of_stock ? "bad" : "" },
    { label: "Low stock", value: s.low_stock, filter: "low", cls: s.low_stock ? "warn" : "" },
    {
      label: `Expired / expiring in ${s.expiry_warning_days}d`,
      value: s.expired + s.expiring_soon,
      filter: "expiring",
      cls: s.expired ? "bad" : s.expiring_soon ? "warn" : "",
    },
  ];
  $("#summary").innerHTML = tiles
    .map(
      (t) => `<button class="tile ${t.cls || ""}" data-filter="${t.filter}">
        <span class="value">${t.value}</span><span class="label">${esc(t.label)}</span></button>`
    )
    .join("");
  $$("#summary .tile").forEach((b) =>
    b.addEventListener("click", () => {
      $("#filter-status").value = b.dataset.filter;
      renderItems();
    })
  );
}

function categories() {
  return [...new Set(state.items.map((i) => i.cat))].sort((a, b) => a.localeCompare(b));
}

function renderCategories() {
  const select = $("#filter-cat");
  const current = select.value;
  const cats = categories();
  select.innerHTML =
    `<option value="">All categories</option>` + cats.map((c) => `<option>${esc(c)}</option>`).join("");
  select.value = cats.includes(current) ? current : "";
  $("#cat-list").innerHTML = cats.map((c) => `<option value="${esc(c)}">`).join("");
}

function renderItems() {
  const q = $("#search").value.trim().toLowerCase();
  const cat = $("#filter-cat").value;
  const status = $("#filter-status").value;

  const rows = state.items.filter((item) => {
    if (cat && item.cat !== cat) return false;
    if (q && !`${item.name} ${item.cat}`.toLowerCase().includes(q)) return false;
    if (status) {
      const keys = itemStatus(item).map((f) => f.key);
      if (status === "attention" ? keys.includes("ok") : !keys.includes(status)) return false;
    }
    return true;
  });

  let html = "";
  let lastCat = null;
  for (const item of rows) {
    if (item.cat !== lastCat) {
      html += `<tr class="group"><td colspan="6">${esc(item.cat)}</td></tr>`;
      lastCat = item.cat;
    }
    const flags = itemStatus(item);
    html += `<tr data-id="${item.id}">
      <td>${
        isAdmin()
          ? `<button class="link item-name" data-act="edit" title="Edit item">${esc(item.name)}</button>`
          : `<span class="item-name">${esc(item.name)}</span>`
      }</td>
      <td class="num">${fmtNum(item.qty)} <span class="unit">${esc(item.unit)}</span></td>
      <td class="num hide-sm">${fmtNum(item.min)}</td>
      <td class="hide-sm">${item.exp ? fmtDate(item.exp) : '<span class="muted">—</span>'}</td>
      <td>${flags.map((f) => `<span class="badge ${f.cls}">${esc(f.text)}</span>`).join(" ")}</td>
      <td class="actions-col"><div class="actions">
        <button class="btn icon" data-act="out" title="Use / remove stock" aria-label="Remove stock">−</button>
        <button class="btn icon" data-act="in" title="Add stock" aria-label="Add stock">+</button>
        ${isAdmin() ? '<button class="btn small ghost hide-sm" data-act="edit">Edit</button>' : ""}
      </div></td>
    </tr>`;
  }
  $("#items-body").innerHTML = html;
  $("#items-empty").hidden = rows.length > 0;
  $("#items-empty").textContent = state.items.length ? "No items match." : "No items yet.";
}

$("#search").addEventListener("input", renderItems);
$("#filter-cat").addEventListener("change", renderItems);
$("#filter-status").addEventListener("change", renderItems);

$("#items-body").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const item = state.items.find((i) => i.id === Number(btn.closest("tr").dataset.id));
  if (!item) return;
  if (btn.dataset.act === "edit") openItemDialog(item);
  else openAdjustDialog(item, btn.dataset.act);
});

// ----- stock in / out dialog -----

let adjustItem = null;

function openAdjustDialog(item, reason) {
  adjustItem = item;
  const form = $("#adjust-form");
  form.reset();
  showFormError(form, "");
  form.reason.value = reason;
  $("#adjust-title").textContent = item.name;
  $("#adjust-current").textContent = `In stock: ${fmtNum(item.qty)} ${item.unit}`;
  $("#adjust-dialog").showModal();
  form.amount.focus();
}

$("#adjust-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const amount = Number(form.amount.value);
  const reason = form.reason.value;
  if (!(amount > 0)) return showFormError(form, "Enter an amount above zero");
  try {
    const updated = await api(`/items/${adjustItem.id}/adjust`, {
      method: "POST",
      body: { change: reason === "in" ? amount : -amount, reason, note: form.note.value },
    });
    $("#adjust-dialog").close();
    toast(`${updated.name}: now ${fmtNum(updated.qty)} ${updated.unit}`);
    loadItems();
  } catch (ex) {
    showFormError(form, ex.message);
  }
});

// ----- add / edit item dialog -----

let editingItem = null;

function openItemDialog(item = null) {
  editingItem = item;
  const form = $("#item-form");
  form.reset();
  showFormError(form, "");
  $("#item-dialog-title").textContent = item ? "Edit item" : "Add item";
  $("#delete-item").hidden = !item;
  if (item) {
    form.name.value = item.name;
    form.cat.value = item.cat;
    form.qty.value = item.qty;
    form.unit.value = item.unit;
    form.min.value = item.min;
    form.exp.value = item.exp || "";
  } else if ($("#filter-cat").value) {
    form.cat.value = $("#filter-cat").value;
  }
  $("#item-dialog").showModal();
  form.name.focus();
}

$("#add-item").addEventListener("click", () => openItemDialog());

$("#item-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const body = {
    name: form.name.value,
    cat: form.cat.value,
    qty: form.qty.value,
    unit: form.unit.value,
    min: form.min.value,
    exp: form.exp.value || null,
  };
  try {
    if (editingItem) await api(`/items/${editingItem.id}`, { method: "PUT", body });
    else await api("/items", { method: "POST", body });
    $("#item-dialog").close();
    toast(editingItem ? "Item updated" : "Item added");
    loadItems();
  } catch (ex) {
    showFormError(form, ex.message);
  }
});

$("#delete-item").addEventListener("click", async () => {
  if (!editingItem || !confirm(`Delete "${editingItem.name}"? This cannot be undone.`)) return;
  try {
    await api(`/items/${editingItem.id}`, { method: "DELETE" });
    $("#item-dialog").close();
    toast("Item deleted");
    loadItems();
  } catch (ex) {
    showFormError($("#item-form"), ex.message);
  }
});

// ----- export / import -----

$("#export").addEventListener("click", async () => {
  try {
    const data = await api("/export");
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `ccrow-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (ex) {
    toast(ex.message, true);
  }
});

$("#import-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const items = Array.isArray(data) ? data : data.items;
    if (!Array.isArray(items)) throw new Error("This file has no items list");
    if (!confirm(`Import ${items.length} items? Items with the same category and name will be overwritten.`)) return;
    const result = await api("/import", { method: "POST", body: { items } });
    toast(`Imported: ${result.created} added, ${result.updated} updated`);
    loadItems();
  } catch (ex) {
    toast(ex instanceof SyntaxError ? "That file is not valid JSON" : ex.message, true);
  }
});

// ---------- history ----------

const REASON_LABELS = { in: "Stock in", out: "Used / sold", waste: "Wasted", correction: "Correction", initial: "New item", adjust: "Adjusted" };

async function loadHistory() {
  try {
    const rows = await api("/movements?limit=200");
    $("#history-body").innerHTML = rows
      .map(
        (m) => `<tr>
        <td>${fmtDateTime(m.created_at)}</td>
        <td>${esc(m.item_name)}</td>
        <td class="num ${m.change > 0 ? "pos" : "neg"}">${m.change > 0 ? "+" : ""}${fmtNum(m.change)}</td>
        <td class="num">${fmtNum(m.qty_after)}</td>
        <td>${esc(REASON_LABELS[m.reason] || m.reason)}</td>
        <td class="hide-sm">${esc(m.note || "")}</td>
        <td class="hide-sm">${esc(m.username || "")}</td>
      </tr>`
      )
      .join("");
    $("#history-empty").hidden = rows.length > 0;
  } catch (ex) {
    toast(ex.message, true);
  }
}

$("#refresh-history").addEventListener("click", loadHistory);

// ---------- users ----------

async function loadUsers() {
  try {
    const users = await api("/users");
    $("#users-body").innerHTML = users
      .map(
        (u) => `<tr data-id="${u.id}">
        <td>${esc(u.username)}</td>
        <td>${esc(u.role)}</td>
        <td>${fmtDate(u.created_at)}</td>
        <td class="actions-col">${
          u.id === state.user.id ? '<span class="muted">you</span>' : '<button class="btn small ghost danger" data-act="delete">Remove</button>'
        }</td>
      </tr>`
      )
      .join("");
  } catch (ex) {
    toast(ex.message, true);
  }
}

$("#users-body").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-act=delete]");
  if (!btn) return;
  const row = btn.closest("tr");
  if (!confirm(`Remove user "${row.cells[0].textContent}"?`)) return;
  try {
    await api(`/users/${row.dataset.id}`, { method: "DELETE" });
    loadUsers();
  } catch (ex) {
    toast(ex.message, true);
  }
});

$("#user-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  try {
    await api("/users", {
      method: "POST",
      body: { username: form.username.value, password: form.password.value, role: form.role.value },
    });
    form.reset();
    toast("User added");
    loadUsers();
  } catch (ex) {
    toast(ex.message, true);
  }
});

// ---------- dialogs ----------

$$("dialog [data-close]").forEach((b) => b.addEventListener("click", () => b.closest("dialog").close()));

// ---------- start ----------

(async function init() {
  if (!state.token) return logout();
  try {
    const { user } = await api("/auth/me");
    enterApp(user);
  } catch {
    logout();
  }
})();
