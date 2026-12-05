"use strict";
// Reports: pick a report, choose dates, view, print or download as CSV.

registerView("reports", {
  title: "Reports",
  icon: "📊",
  nav: true,
  order: 6,
  perm: ["reports.view", "costs.view", "invoices.view", "counts.enter"],
  async load(main, [key]) {
    const list = await api("/reports");
    if (!key) {
      main.innerHTML = `<div class="page-head"><h1>Reports</h1></div>
        <div class="report-grid">${list.map((r) => `<a class="card report-link" href="#/reports/${r.key}"><strong>${esc(r.title)}</strong>${r.dated ? `<span class="muted">Choose dates</span>` : `<span class="muted">As of today</span>`}</a>`).join("")}</div>`;
      return;
    }
    const meta = list.find((r) => r.key === key);
    if (!meta) throw new Error("Report not found");
    const f = { from: monthStart(), to: today() };
    main.innerHTML = `<div class="page-head"><a href="#/reports" class="btn ghost small">← Reports</a><h1>${esc(meta.title)}</h1></div>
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
  },
});
