"use strict";
// Reports: each group (Stock, Team, Business) has its own Reports tab with just its reports.
// Pick a report, choose dates, view, print or download as CSV.

const REPORT_SECTIONS = {
  stockreports: {
    title: "Stock reports",
    groups: [
      ["Stock", ["stock_on_hand", "valuation_by_category", "movements", "low_stock", "expiry", "wastage", "count_variance"]],
      ["Buying", ["price_history", "open_orders", "deliveries", "supplier_performance"]],
      ["Menu", ["menu_costing"]],
    ],
  },
  teamreports: {
    title: "Team reports",
    groups: [
      ["Payroll", ["payroll_summary", "labour_cost", "statutory_summary", "overtime_analysis", "payroll_variance", "annual_remuneration"]],
      ["Attendance & leave", ["attendance_exceptions", "leave_taken"]],
      ["Operations", ["operations_log", "maintenance_costs", "training_matrix"]],
      ["Recognition", ["eotm_history"]],
    ],
  },
  bizreports: {
    title: "Business reports",
    groups: [
      ["Invoices & expenses", ["invoice_register", "expenses_by_category", "monthly_expenses", "exceptions", "tax_summary"]],
      ["Suppliers & payments", ["supplier_spend", "payables_ageing", "payments"]],
      ["Customers", ["loyalty_summary", "customer_feedback"]],
    ],
  },
};
// A report not listed above shows under Business.
const sectionOfReport = (key) =>
  Object.keys(REPORT_SECTIONS).find((s) => REPORT_SECTIONS[s].groups.some(([, keys]) => keys.includes(key))) || "bizreports";
const reportsIn = (section) => (state.reportList || []).filter((r) => sectionOfReport(r.key) === section);

async function reportsPage(main, section, key) {
  const list = state.reportList || (state.reportList = await api("/reports"));
  const mine = reportsIn(section);
  if (!key) {
    const known = new Set(REPORT_SECTIONS[section].groups.flatMap(([, keys]) => keys));
    const groups = [...REPORT_SECTIONS[section].groups, ["Other", mine.filter((r) => !known.has(r.key)).map((r) => r.key)]];
    main.innerHTML = groups
      .map(([title, keys]) => {
        const items = keys.map((k) => mine.find((r) => r.key === k)).filter(Boolean);
        return items.length
          ? `<h2 class="section">${esc(title)}</h2><div class="report-grid">${items
              .map((r) => `<a class="card report-link" href="#/${section}/${r.key}"><strong>${esc(r.title)}</strong><span class="muted">${r.dated ? "Choose dates" : "As of today"}</span></a>`)
              .join("")}</div>`
          : "";
      })
      .join("") || `<p class="empty">No reports here for your role.</p>`;
    return;
  }
  const meta = list.find((r) => r.key === key);
  if (!meta) throw new Error("Report not found");
  const f = { from: monthStart(), to: today() };
  main.innerHTML = `<div class="page-head"><a href="#/${section}" class="btn ghost small">← Reports</a><h1>${esc(meta.title)}</h1></div>
    <div class="toolbar no-print">
      ${meta.dated ? `<label class="inline">From <input type="date" id="r-from" value="${f.from}" /></label><label class="inline">To <input type="date" id="r-to" value="${f.to}" /></label>` : ""}
      <span class="spacer"></span><button class="btn ghost" id="r-print">Print / PDF</button><button class="btn" id="r-csv">Download CSV (Excel)</button>
    </div>
    <p class="print-only"><strong>${esc(state.settings.company_name || "")}</strong> · ${esc(meta.title)}${meta.dated ? "" : ` · ${fmtDate(today())}`}</p>
    <div id="r-body"><p class="muted">Loading…</p></div>`;
  let data;
  const load = async () => {
    const qs = meta.dated ? `?from=${$("#r-from").value}&to=${$("#r-to").value}` : "";
    data = await api(`/reports/${key}${qs}`);
    $("#r-body").innerHTML = (meta.dated ? `<p class="muted">${fmtDate(data.from)} – ${fmtDate(data.to)} · ${data.rows.length} rows</p>` : `<p class="muted">${data.rows.length} rows</p>`) +
      tableHtml(data.columns, data.rows, { empty: "Nothing to show for this period.", totals: data.totals }) + (data.note ? `<p class="muted">${esc(data.note)}</p>` : "");
  };
  $("#r-from")?.addEventListener("change", load);
  $("#r-to")?.addEventListener("change", load);
  $("#r-print").addEventListener("click", () => window.print());
  $("#r-csv").addEventListener("click", () => downloadFile(`${key}-${meta.dated ? `${data.from}_${data.to}` : today()}.csv`, "﻿" + toCsv(data.columns, data.rows)));
  await load();
}

for (const section of Object.keys(REPORT_SECTIONS)) {
  registerView(section, {
    title: REPORT_SECTIONS[section].title,
    perm: () => reportsIn(section).length > 0,
    load: (main, [key]) => reportsPage(main, section, key),
  });
}

// Old links (#/reports/<key>, e.g. from the dashboard) open the report in its own section.
registerView("reports", {
  title: "Reports",
  perm: () => (state.reportList || []).length > 0,
  async load(main, [key]) {
    const section = key ? sectionOfReport(key) : Object.keys(REPORT_SECTIONS).find((s) => reportsIn(s).length);
    location.replace(`#/${section}${key ? `/${key}` : ""}`);
  },
});
