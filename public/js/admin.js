"use strict";
// Users & roles, audit log and settings.

const ROLE_HELP = {
  admin: "Everything, including users, settings and the audit log.",
  manager: "Stock, counts approval, purchase orders and deliveries approval, invoices approval, suppliers, reports.",
  storekeeper: "Stock in/out, items, counts, suppliers, purchase orders, receiving deliveries, invoice entry.",
  finance: "Invoices, approvals, payments, suppliers (incl. bank), reports.",
  hr: "Stock in/out for now. Staff & payroll screens come in a later stage.",
  cashier: "Stock in/out only.",
  kitchen: "Stock in/out and wastage only. No costs or finance.",
  staff: "Stock in/out only (older accounts).",
};

registerView("users", {
  title: "Users",
  icon: "👥",
  nav: true,
  order: 8,
  perm: "users.manage",
  async load(main) {
    const [users, roles] = await Promise.all([api("/users"), api("/meta/roles")]);
    main.innerHTML = `<div class="page-head"><h1>Users</h1><span class="spacer"></span><button class="btn primary" id="add-user">+ Add user</button></div>
      ${tableHtml(
        [["name_html", "User", "html"], ["role_txt", "Role"], ["status", "Status", "html"], ["last_login_at", "Last login", "datetime"], ["act", "", "html"]],
        users.map((u) => ({
          ...u,
          name_html: `<strong>${esc(u.username)}</strong>${u.full_name ? `<div class="sub">${esc(u.full_name)}</div>` : ""}`,
          role_txt: roles[u.role] || u.role,
          status: u.active ? badge("Active", "ok") : badge("Switched off"),
          act: u.id === state.user.id ? '<span class="muted">you</span>' : `<button class="btn small" data-edit="${u.id}">Edit</button>`,
        }))
      )}
      <div class="card section"><h3>What each role can do</h3><dl class="facts">${Object.entries(roles).map(([k, v]) => `<dt>${esc(v)}</dt><dd>${esc(ROLE_HELP[k] || "")}</dd>`).join("")}</dl></div>`;
    const roleOpts = (sel) => options(Object.entries(roles), sel);
    $("#add-user").addEventListener("click", () =>
      openDialog({
        title: "Add user",
        body: `<div class="row"><label>Username <input name="username" required autocapitalize="none" /></label><label>Full name <input name="full_name" /></label></div>
          <div class="row"><label>Password (6+ characters) <input name="password" type="password" minlength="6" required autocomplete="new-password" /></label>
          <label>Role <select name="role">${roleOpts("staff")}</select></label></div>`,
        onSubmit: async (f) => {
          await api("/users", { method: "POST", body: Object.fromEntries(new FormData(f)) });
          toast("User added");
          route();
        },
      })
    );
    $$("[data-edit]", main).forEach((b) =>
      b.addEventListener("click", () => {
        const u = users.find((x) => x.id === Number(b.dataset.edit));
        openDialog({
          title: `Edit ${u.username}`,
          body: `<label>Full name <input name="full_name" value="${esc(u.full_name || "")}" /></label>
            <label>Role <select name="role">${roleOpts(u.role)}</select></label>
            <label>New password (leave blank to keep) <input name="password" type="password" minlength="6" autocomplete="new-password" /></label>
            <label class="check"><input type="checkbox" name="active" ${u.active ? "checked" : ""} /> Account active (untick to stop this person logging in)</label>`,
          actions: [{
            label: "Delete user", cls: "ghost danger",
            onClick: async () => {
              if (!(await confirmDialog("Delete user", `Delete ${u.username}? Switching the account off is usually better: it keeps their name on history.`, { okLabel: "Delete" }))) return false;
              await api(`/users/${u.id}`, { method: "DELETE" });
              route();
            },
          }],
          onSubmit: async (f) => {
            await api(`/users/${u.id}`, { method: "PUT", body: { full_name: f.full_name.value, role: f.role.value, active: f.active.checked, password: f.password.value || undefined } });
            toast("Saved");
            route();
          },
        });
      })
    );
  },
});

function auditTable(rows) {
  const describe = (r) => {
    if (!r.details) return "";
    const d = r.details;
    if (d.changes) return Object.entries(d.changes).map(([k, v]) => (typeof v === "object" && v ? `${k}: ${v.from ?? "—"} → ${v.to ?? "—"}` : `${k}: ${v}`)).join("; ");
    return Object.entries(d).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join("; ");
  };
  return tableHtml(
    [["at", "When", "datetime"], ["username", "Who"], ["action", "Action"], ["what", "Record"], ["desc", "Details"]],
    rows.map((r) => ({ ...r, what: r.entity ? `${r.entity}${r.entity_id ? " #" + r.entity_id : ""}` : "", desc: describe(r) })),
    { empty: "No history yet." }
  );
}

registerView("audit", {
  title: "Audit log",
  icon: "🛡️",
  nav: true,
  order: 9,
  perm: "audit.view",
  async load(main) {
    main.innerHTML = `<div class="page-head"><h1>Audit log</h1></div>
      <p class="muted">Who did what and when: logins, approvals, edits, payments, exports and settings changes. This list can't be edited.</p>
      <div class="toolbar"><input id="a-user" placeholder="Filter by username" /><select id="a-entity">${options([["", "All records"], ["item", "Items"], ["invoice", "Invoices"], ["stock_count", "Stock counts"], ["supplier", "Suppliers"], ["user", "Users"], ["setting", "Settings"]])}</select></div>
      <div id="a-table"></div>`;
    const load = async () => {
      const qs = new URLSearchParams({ limit: 500, ...($("#a-user").value ? { username: $("#a-user").value } : {}), ...($("#a-entity").value ? { entity: $("#a-entity").value } : {}) });
      $("#a-table").innerHTML = auditTable(await api(`/audit?${qs}`));
    };
    $("#a-user").addEventListener("change", load);
    $("#a-entity").addEventListener("change", load);
    await load();
  },
});

registerView("settings", {
  title: "Settings",
  icon: "⚙️",
  nav: true,
  order: 10,
  perm: "settings.edit",
  async load(main) {
    const s = await api("/settings");
    main.innerHTML = `<div class="page-head"><h1>Settings</h1></div>
      <form class="card settings-form" id="set-form">
        <label>Business name <input name="company_name" value="${esc(s.company_name || "")}" /></label>
        <div class="row">
          <label>Stock count: flag differences worth more than (RM) <input name="count_variance_value_limit" type="number" min="0" step="1" value="${s.count_variance_value_limit ?? 50}" /></label>
          <label>Invoices: flag price changes bigger than (%) <input name="invoice_price_variance_pct" type="number" min="0" step="1" value="${s.invoice_price_variance_pct ?? 10}" /></label>
        </div>
        <div class="row">
          <label>Purchase orders above this need a manager (RM) <input name="po_approval_limit" type="number" min="0" step="1" value="${s.po_approval_limit ?? 500}" /></label>
          <label>Deliveries: price change needing approval (%) <input name="grn_price_variance_pct" type="number" min="0" step="1" value="${s.grn_price_variance_pct ?? 10}" /></label>
        </div>
        <div class="row">
          <label>Target food cost (% of selling price) <input name="target_food_cost_pct" type="number" min="1" max="100" step="1" value="${s.target_food_cost_pct ?? 30}" /></label>
        </div>
        <h2 class="section">Staff and payroll</h2>
        <label>Business address (shown on payslips) <input name="company_address" value="${esc(s.company_address || "")}" /></label>
        <div class="row">
          <label>Employer EPF no <input name="employer_epf_no" value="${esc(s.employer_epf_no || "")}" /></label>
          <label>Employer SOCSO no <input name="employer_socso_no" value="${esc(s.employer_socso_no || "")}" /></label>
          <label>Employer tax no (E number) <input name="employer_tax_no" value="${esc(s.employer_tax_no || "")}" /></label>
        </div>
        <div class="row">
          <label>Minimum wage per month (RM) <input name="min_wage_monthly" type="number" min="0" step="0.01" value="${s.min_wage_monthly ?? 1700}" /></label>
          <label>Minimum wage per hour (RM) <input name="min_wage_hourly" type="number" min="0" step="0.01" value="${s.min_wage_hourly ?? 8.72}" /></label>
          <label>Overtime limit per month (hours) <input name="max_ot_hours_month" type="number" min="0" step="1" value="${s.max_ot_hours_month ?? 104}" /></label>
          <label>Minutes late before it counts <input name="late_grace_mins" type="number" min="0" step="1" value="${s.late_grace_mins ?? 5}" /></label>
        </div>
        <h2 class="section">Employee of the Month</h2>
        <p class="muted">How much each category counts (the app works out the share, so they don't have to add up to 100).</p>
        <div class="row">${[["attendance", "Attendance"], ["service", "Customer service"], ["teamwork", "Teamwork"], ["quality", "Quality & SOP"], ["productivity", "Productivity"], ["initiative", "Initiative"], ["manager", "Manager review"]]
          .map(([k, l]) => `<label>${l} <input name="w_${k}" type="number" min="0" step="1" value="${s.eotm_weights?.[k] ?? 0}" /></label>`).join("")}</div>
        <label>New starters need this many days to win <input name="eotm_min_service_days" type="number" min="0" step="1" value="${s.eotm_min_service_days ?? 30}" /></label>
        <h2 class="section">Customer loyalty</h2>
        <div class="row">
          <label>Points per RM1 spent <input name="loyalty_points_per_rm" type="number" min="0" step="0.1" value="${s.loyalty_points_per_rm ?? 1}" /></label>
          <label>Referral bonus (points, to both) <input name="loyalty_referral_bonus" type="number" min="0" step="1" value="${s.loyalty_referral_bonus ?? 50}" /></label>
          <label>Birthday bonus (points) <input name="loyalty_birthday_bonus" type="number" min="0" step="1" value="${s.loyalty_birthday_bonus ?? 100}" /></label>
        </div>
        <label>Tiers, one per line as "Name: points earned in total" <textarea name="loyalty_tiers" rows="3">${esc((s.loyalty_tiers || []).map((t) => `${t.name}: ${t.min}`).join("\n"))}</textarea></label>
        <label>Expense categories (one per line) <textarea name="expense_categories" rows="8">${esc((s.expense_categories || []).join("\n"))}</textarea></label>
        <label>Departments for stock issues (one per line) <textarea name="departments" rows="4">${esc((s.departments || []).join("\n"))}</textarea></label>
        <p class="error" hidden></p>
        <div class="dialog-actions"><span class="spacer"></span><button class="btn primary">Save settings</button></div>
      </form>`;
    $("#set-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = e.target;
      try {
        state.settings = await api("/settings", {
          method: "PUT",
          body: {
            company_name: f.company_name.value,
            count_variance_value_limit: f.count_variance_value_limit.value,
            invoice_price_variance_pct: f.invoice_price_variance_pct.value,
            po_approval_limit: f.po_approval_limit.value,
            grn_price_variance_pct: f.grn_price_variance_pct.value,
            target_food_cost_pct: f.target_food_cost_pct.value,
            company_address: f.company_address.value,
            employer_epf_no: f.employer_epf_no.value,
            employer_socso_no: f.employer_socso_no.value,
            employer_tax_no: f.employer_tax_no.value,
            min_wage_monthly: f.min_wage_monthly.value,
            min_wage_hourly: f.min_wage_hourly.value,
            max_ot_hours_month: f.max_ot_hours_month.value,
            late_grace_mins: f.late_grace_mins.value,
            expense_categories: f.expense_categories.value.split("\n"),
            departments: f.departments.value.split("\n"),
            eotm_weights: Object.fromEntries(["attendance", "service", "teamwork", "quality", "productivity", "initiative", "manager"].map((k) => [k, f[`w_${k}`].value])),
            eotm_min_service_days: f.eotm_min_service_days.value,
            loyalty_points_per_rm: f.loyalty_points_per_rm.value,
            loyalty_referral_bonus: f.loyalty_referral_bonus.value,
            loyalty_birthday_bonus: f.loyalty_birthday_bonus.value,
            loyalty_tiers: f.loyalty_tiers.value.split("\n").map((l) => l.split(":")).filter((p) => p[0].trim()).map(([name, min]) => ({ name: name.trim(), min: Number(min) || 0 })),
          },
        });
        state.meta.categories = state.settings.expense_categories;
        state.meta.departments = state.settings.departments;
        $$(".company-name").forEach((el) => (el.textContent = state.settings.company_name));
        toast("Settings saved");
      } catch (ex) {
        showFormError(f, ex.message);
      }
    });
  },
});
