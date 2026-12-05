"use strict";
// Operations: today's checklists, temperature logs, equipment & maintenance, incidents.

const EQ_STATUS = { working: ["Working", "ok"], broken: ["Broken", "bad"], retired: ["Retired", ""] };
const INCIDENT_KINDS = { customer: "Customer", safety: "Workplace safety", food_safety: "Food safety", equipment: "Equipment", operational: "Operational" };
const opsTab = { tab: "today" };

async function uploadOpsFile(file) {
  return api("/ops-files", { method: "POST", raw: file, headers: { "Content-Type": file.type || "application/octet-stream", "X-Filename": encodeURIComponent(file.name || "photo") } });
}
async function openOpsFile(id) {
  window.open(URL.createObjectURL(await api(`/ops-files/${id}`, { blob: true })), "_blank");
}

registerView("ops", {
  title: "Operations",
  icon: "🧹",
  nav: true,
  order: 5.5,
  perm: "ops.log",
  async load(main, [kind, id]) {
    if (kind === "equipment" && id) return equipmentPage(main, Number(id));
    if (["today", "temps", "equipment", "incidents", "setup"].includes(kind)) opsTab.tab = kind;
    const tabs = [["today", "Today's checklists"], ["temps", "Temperatures"], ["equipment", "Equipment"], ["incidents", "Incidents"], ...(can("ops.manage") ? [["setup", "Checklist setup"]] : [])];
    main.innerHTML = `<div class="page-head"><h1>Operations</h1><span class="spacer"></span>
        <button class="btn" id="report-incident">Report an incident</button></div>
      <div class="chips">${tabs.map(([k, l]) => `<a class="chip ${opsTab.tab === k ? "active" : ""}" href="#/ops/${k}">${l}</a>`).join("")}</div>
      <div id="o-body"><p class="muted">Loading…</p></div>`;
    $("#report-incident").addEventListener("click", () => incidentDialog());
    const body = $("#o-body");
    return { today: todayTab, temps: tempsTab, equipment: equipmentTab, incidents: incidentsTab, setup: setupChecklistsTab }[opsTab.tab](body);
  },
});

// ---------- checklists ----------

async function todayTab(body) {
  const d = await api("/checklists");
  body.innerHTML = `<p class="muted">${fmtDate(d.day)}. Tick each item as you go. If something can't be done, write a note on it instead.</p>
    ${d.today.length ? d.today.map(({ template: t, run }) => {
      const st = run ? (run.status === "verified" ? badge(`Checked by ${run.verified_by}`, "ok") : run.status === "done" ? badge(`Done by ${run.completed_by}`, "ok") : badge("Started", "warn")) : badge("Not started", "warn");
      return `<div class="card checklist" data-t="${t.id}"><div class="page-head"><h2>${esc(t.name)}</h2>${st}<span class="spacer"></span>
          ${run?.status === "done" && can("ops.manage") ? `<button class="btn small" data-verify="${run.id}">Mark as checked</button>` : ""}</div>
        ${t.items.map((txt, i) => {
          const it = run?.items?.[i] || {};
          const locked = run?.status === "verified";
          return `<div class="check-item"><label class="check"><input type="checkbox" data-i="${i}" ${it.done ? "checked" : ""} ${locked ? "disabled" : ""} /> ${esc(txt)}</label>
            <input class="note-in" data-n="${i}" placeholder="Note (if not done)" value="${esc(it.note || "")}" ${locked ? "disabled" : ""} /></div>`;
        }).join("")}
        ${run?.status !== "verified" ? `<div class="dialog-actions"><button class="btn ghost" data-save="${t.id}">Save for later</button><span class="spacer"></span><button class="btn primary" data-finish="${t.id}">Finished</button></div>` : ""}
      </div>`;
    }).join("") : `<div class="card"><p>No checklists are due today.</p></div>`}
    ${d.recent.length ? `<h2 class="section">Last 7 days</h2>${tableHtml([["day", "Date", "date"], ["name", "Checklist"], ["st", "Status", "html"], ["completed_by", "Done by"], ["verified_by", "Checked by"]],
      d.recent.map((r) => ({ ...r, st: badge(label(r.status), r.status === "in_progress" ? "warn" : "ok") })))}` : ""}`;
  const send = async (tid, finish) => {
    const card = $(`[data-t="${tid}"]`, body);
    const items = $$("[data-i]", card).map((c) => ({ done: c.checked, note: $(`[data-n="${c.dataset.i}"]`, card).value }));
    try {
      await api(`/checklists/${tid}/run`, { method: "POST", body: { items, finish } });
      toast(finish ? "Checklist finished. Thank you!" : "Saved");
      todayTab(body);
    } catch (ex) {
      toast(ex.message, true);
    }
  };
  $$("[data-save]", body).forEach((b) => b.addEventListener("click", () => send(b.dataset.save, false)));
  $$("[data-finish]", body).forEach((b) => b.addEventListener("click", () => send(b.dataset.finish, true)));
  $$("[data-verify]", body).forEach((b) => b.addEventListener("click", async () => {
    await api(`/checklist-runs/${b.dataset.verify}/verify`, { method: "POST" });
    todayTab(body);
  }));
}

async function setupChecklistsTab(body) {
  const d = await api("/checklists");
  body.innerHTML = `<div class="toolbar"><span class="spacer"></span><button class="btn primary" id="new-tpl">+ New checklist</button></div>
    ${tableHtml([["name", "Checklist"], ["kindtxt", "Type"], ["area", "Area"], ["freq", "How often"], ["n", "Items", "num"], ["act", "", "html"]],
      d.templates.map((t) => ({ ...t, kindtxt: label(t.kind), freq: { daily: "Every day", weekly: "Mondays", monthly: "1st of the month" }[t.frequency] + (t.active ? "" : " (off)"),
        n: t.items.length, act: `<button class="btn ghost small" data-tpl="${t.id}">Edit</button>` })))}`;
  const dlg = (t) =>
    openDialog({
      title: t ? `Edit ${t.name}` : "New checklist",
      body: `<label>Name <input name="name" required value="${esc(t?.name || "")}" /></label>
        <div class="row"><label>Type <select name="kind">${options([["opening", "Opening"], ["closing", "Closing"], ["cleaning", "Cleaning"], ["prep", "Kitchen prep"], ["other", "Other"]], t?.kind || "opening")}</select></label>
          <label>Area <input name="area" value="${esc(t?.area || "")}" /></label>
          <label>How often <select name="frequency">${options([["daily", "Every day"], ["weekly", "Weekly (Mondays)"], ["monthly", "Monthly (1st)"]], t?.frequency || "daily")}</select></label></div>
        <label>Items, one per line <textarea name="items" rows="8" required>${esc((t?.items || []).join("\n"))}</textarea></label>
        <label class="check"><input type="checkbox" name="active" ${t?.active === false ? "" : "checked"} /> In use</label>`,
      onSubmit: async (f) => {
        const b = { name: f.name.value, kind: f.kind.value, area: f.area.value, frequency: f.frequency.value, items: f.items.value, active: f.active.checked, sort: t?.sort ?? 99 };
        await api(t ? `/checklist-templates/${t.id}` : "/checklist-templates", { method: t ? "PUT" : "POST", body: b });
        setupChecklistsTab(body);
      },
    });
  $("#new-tpl").addEventListener("click", () => dlg(null));
  $$("[data-tpl]", body).forEach((b) => b.addEventListener("click", () => dlg(d.templates.find((t) => t.id === Number(b.dataset.tpl)))));
}

// ---------- temperatures ----------

async function tempsTab(body) {
  const d = await api("/temps?days=14");
  const units = d.units.filter((u) => u.active);
  body.innerHTML = `${units.length ? `<form id="temp-form" class="card"><h2 class="section">Log a temperature</h2>
      <div class="row"><label>Fridge / freezer <select name="unit_id">${options(units.map((u) => [u.id, `${u.name} (${u.min_c ?? "–"} to ${u.max_c ?? "–"}°C)`]))}</select></label>
        <label>Reading (°C) <input name="reading_c" type="number" step="0.1" required inputmode="decimal" /></label>
        <label>If out of range: what you did <input name="action" placeholder="e.g. moved food, called repair, re-checked in 30 min" /></label></div>
      <p class="error" hidden></p><div class="dialog-actions"><span class="spacer"></span><button class="btn primary">Save reading</button></div></form>` : ""}
    <h2 class="section">Fridges and freezers</h2>
    ${tableHtml([["name", "Unit"], ["range", "Safe range"], ["last", "Last reading", "html"]],
      d.units.map((u) => ({ ...u, range: `${u.min_c ?? "–"} to ${u.max_c ?? "–"}°C`,
        last: u.last_logged_at ? `${fmtNum(u.last_reading)}°C ${u.last_in_range ? "" : badge("Out of range", "bad")} <span class="muted">${fmtDateTime(u.last_logged_at)}</span>` : '<span class="muted">none yet</span>' })),
      { empty: "No fridges or freezers set up yet." })}
    ${can("ops.manage") ? `<button class="btn ghost small" id="new-unit">+ Add a fridge / freezer</button>` : ""}
    <h2 class="section">Last 14 days</h2>
    ${tableHtml([["at", "When"], ["unit", "Unit"], ["r", "°C", "numhtml"], ["action", "Action taken"], ["logged_by", "By"], ["res", "", "html"]],
      d.logs.map((l) => ({ ...l, r: l.in_range ? fmtNum(l.reading_c) : `<strong class="neg">${fmtNum(l.reading_c)}</strong>`,
        res: !l.in_range && !l.resolved_at && can("ops.manage") ? `<button class="btn small" data-res="${l.id}">Mark sorted</button>` : l.resolved_by ? `<span class="muted">Sorted by ${esc(l.resolved_by)}</span>` : "" })),
      { empty: "No readings yet." })}`;
  $("#temp-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const f = ev.target;
    try {
      const r = await api("/temp-logs", { method: "POST", body: { unit_id: f.unit_id.value, reading_c: f.reading_c.value, action: f.action.value } });
      toast(r.in_range ? "Saved: in range" : "Saved: out of range. A manager will see it on the dashboard.", !r.in_range);
      tempsTab(body);
    } catch (ex) {
      showFormError(f, ex.message);
    }
  });
  $("#new-unit")?.addEventListener("click", () =>
    openDialog({
      title: "Add a fridge / freezer",
      body: `<label>Name <input name="name" required placeholder="e.g. Bar under-counter chiller" /></label>
        <div class="row"><label>Type <select name="kind">${options([["chiller", "Chiller / fridge (0 to 5°C)"], ["freezer", "Freezer (-25 to -18°C)"], ["hot_holding", "Hot holding (63°C+)"], ["other", "Other"]], "chiller")}</select></label>
          <label>Lowest (°C, blank = usual) <input name="min_c" type="number" step="0.1" /></label><label>Highest (°C) <input name="max_c" type="number" step="0.1" /></label></div>`,
      onSubmit: async (f) => {
        await api("/temp-units", { method: "POST", body: { name: f.name.value, kind: f.kind.value, min_c: f.min_c.value, max_c: f.max_c.value } });
        tempsTab(body);
      },
    })
  );
  $$("[data-res]", body).forEach((b) => b.addEventListener("click", () =>
    openDialog({
      title: "Problem sorted",
      body: `<label>What fixed it <input name="note" /></label>`,
      onSubmit: async (f) => {
        await api(`/temp-logs/${b.dataset.res}/resolve`, { method: "POST", body: { note: f.note.value } });
        tempsTab(body);
      },
    })
  ));
}

// ---------- equipment ----------

async function equipmentTab(body) {
  const list = await api("/equipment");
  body.innerHTML = `${can("ops.manage") ? `<div class="toolbar"><span class="spacer"></span><button class="btn primary" id="new-eq">+ Add equipment</button></div>` : ""}
    ${tableHtml([["link", "Equipment", "html"], ["category", "Type"], ["location", "Location"], ["st", "Status", "html"], ["svc", "Next service", "html"], ["warranty_until", "Warranty until", "date"]],
      list.map((e) => ({ ...e, link: `<a href="#/ops/equipment/${e.id}">${esc(e.name)}</a>${e.serial_no ? `<div class="sub">${esc(e.serial_no)}</div>` : ""}`,
        st: badge(...EQ_STATUS[e.status]) + (e.open_jobs ? " " + badge(`${e.open_jobs} open job(s)`, "warn") : ""),
        svc: e.next_service_date ? `${fmtDate(e.next_service_date)} ${e.service_due ? badge("Due", "warn") : ""}` : "" })),
      { empty: "No equipment yet. Add your coffee machine, fridges, freezers, oven, POS devices and printers." })}`;
  $("#new-eq")?.addEventListener("click", () => equipmentDialog(null));
}

async function equipmentDialog(e) {
  const sups = can("suppliers.view") ? await api("/suppliers").catch(() => []) : [];
  openDialog({
    title: e ? `Edit ${e.name}` : "Add equipment",
    body: `<div class="row"><label>Name <input name="name" required value="${esc(e?.name || "")}" /></label><label>Type <input name="category" value="${esc(e?.category || "")}" placeholder="e.g. Coffee machine" /></label></div>
      <div class="row"><label>Serial no <input name="serial_no" value="${esc(e?.serial_no || "")}" /></label><label>Location <input name="location" value="${esc(e?.location || "")}" /></label>
        <label>Supplier <select name="supplier_id">${options(sups.map((s) => [s.id, s.name]), e?.supplier_id, { blank: "—" })}</select></label></div>
      <div class="row"><label>Bought on <input type="date" name="purchase_date" value="${e?.purchase_date || ""}" /></label><label>Warranty until <input type="date" name="warranty_until" value="${e?.warranty_until || ""}" /></label>
        <label>Cost (RM) <input type="number" step="0.01" name="cost" value="${e?.cost ?? ""}" /></label></div>
      <div class="row"><label>Service every (days) <input type="number" min="0" name="service_every_days" value="${e?.service_every_days ?? ""}" /></label>
        <label>Next service <input type="date" name="next_service_date" value="${e?.next_service_date || ""}" /></label><label>Looked after by <input name="assigned_to" value="${esc(e?.assigned_to || "")}" placeholder="staff or vendor" /></label></div>
      ${e ? `<label>Status <select name="status">${options(Object.entries(EQ_STATUS).map(([k, v]) => [k, v[0]]), e.status)}</select></label>` : ""}
      <label>Notes <input name="notes" value="${esc(e?.notes || "")}" /></label>`,
    onSubmit: async (f) => {
      const b = Object.fromEntries(["name", "category", "serial_no", "location", "supplier_id", "purchase_date", "warranty_until", "cost", "service_every_days", "next_service_date", "assigned_to", "notes", "status"]
        .filter((k) => f[k]).map((k) => [k, f[k].value]));
      const r = await api(e ? `/equipment/${e.id}` : "/equipment", { method: e ? "PUT" : "POST", body: b });
      go(`#/ops/equipment/${r.id}`);
      if (e) route();
    },
  });
}

async function equipmentPage(main, id) {
  const e = await api(`/equipment/${id}`);
  const manage = can("ops.manage");
  main.innerHTML = `<div class="page-head"><a href="#/ops/equipment" class="btn ghost small">← Equipment</a><h1>${esc(e.name)}</h1>${badge(...EQ_STATUS[e.status])}<span class="spacer"></span>
      <button class="btn" id="breakdown">Report a problem</button>${manage ? `<button class="btn" id="service">Log a service</button><button class="btn ghost" id="edit-eq">Edit</button>` : ""}</div>
    <p class="muted">${[e.category, e.location, e.serial_no && `S/N ${e.serial_no}`, e.supplier_name, e.purchase_date && `bought ${fmtDate(e.purchase_date)}`, e.warranty_until && `warranty to ${fmtDate(e.warranty_until)}`,
      e.next_service_date && `next service ${fmtDate(e.next_service_date)}`].filter(Boolean).map(esc).join(" · ")}</p>
    <h2 class="section">History</h2>
    ${tableHtml([["reported_at", "Date", "date"], ["kindtxt", "What"], ["description", "Details"], ["vendor", "Vendor"], ["quote_amount", "Quote", "money"], ["cost", "Cost", "money"],
      ["downtime_hours", "Down (hrs)", "num"], ["st", "Status", "html"], ["act", "", "html"]],
      e.logs.map((l) => ({ ...l, kindtxt: label(l.kind), st: l.status === "open" ? badge("Open", "warn") : badge("Done", "ok") + (l.resolution ? `<div class="sub">${esc(l.resolution)}</div>` : ""),
        act: (l.document_id ? `<a href="#" data-doc="${l.document_id}">📎</a> ` : "") + (l.status === "open" && manage ? `<button class="btn small" data-job="${l.id}">Update</button>` : "") })),
      { empty: "Nothing logged yet." })}`;
  const logDialog = (kind) =>
    openDialog({
      title: kind === "service" ? "Log a service" : "Report a problem",
      body: `<label>${kind === "service" ? "What was done" : "What's wrong"} <textarea name="description" rows="3" required></textarea></label>
        ${manage ? `<div class="row"><label>Vendor <input name="vendor" /></label><label>Quote (RM) <input name="quote_amount" type="number" step="0.01" /></label><label>Cost (RM) <input name="cost" type="number" step="0.01" /></label></div>` : ""}
        <label>Photo or quotation (optional) <input type="file" name="file" accept="image/*,application/pdf" capture="environment" /></label>`,
      onSubmit: async (f) => {
        let document_id;
        if (f.file.files[0]) document_id = (await uploadOpsFile(f.file.files[0])).id;
        await api(`/equipment/${id}/logs`, { method: "POST", body: { kind, description: f.description.value, vendor: f.vendor?.value, quote_amount: f.quote_amount?.value, cost: f.cost?.value, document_id } });
        toast(kind === "service" ? "Service logged" : "Reported. A manager will see it.");
        route();
      },
    });
  $("#breakdown").addEventListener("click", () => logDialog("breakdown"));
  $("#service")?.addEventListener("click", () => logDialog("service"));
  $("#edit-eq")?.addEventListener("click", () => equipmentDialog(e));
  $$("[data-doc]").forEach((a) => a.addEventListener("click", (ev) => (ev.preventDefault(), openOpsFile(a.dataset.doc))));
  $$("[data-job]").forEach((b) => b.addEventListener("click", () => {
    const l = e.logs.find((x) => x.id === Number(b.dataset.job));
    openDialog({
      title: "Update repair",
      body: `<div class="row"><label>Vendor <input name="vendor" value="${esc(l.vendor || "")}" /></label><label>Quote (RM) <input name="quote_amount" type="number" step="0.01" value="${l.quote_amount ?? ""}" /></label>
          <label>Final cost (RM) <input name="cost" type="number" step="0.01" value="${l.cost ?? ""}" /></label><label>Downtime (hours) <input name="downtime_hours" type="number" step="0.5" value="${l.downtime_hours ?? ""}" /></label></div>
        <label>How it was fixed <input name="resolution" value="${esc(l.resolution || "")}" /></label>
        <label class="check"><input type="checkbox" name="done" /> Fixed, close the job</label>`,
      onSubmit: async (f) => {
        await api(`/maintenance/${l.id}`, { method: "PUT", body: { vendor: f.vendor.value, quote_amount: f.quote_amount.value, cost: f.cost.value, downtime_hours: f.downtime_hours.value, resolution: f.resolution.value, done: f.done.checked } });
        route();
      },
    });
  }));
}

// ---------- incidents ----------

function incidentDialog() {
  openDialog({
    title: "Report an incident",
    body: `<label>Type <select name="kind">${options(Object.entries(INCIDENT_KINDS), "operational")}</select></label>
      <label>What happened? <textarea name="description" rows="4" required></textarea></label>
      <label>What was done straight away (optional) <input name="action" /></label>`,
    submitLabel: "Send",
    onSubmit: async (f) => {
      await api("/incidents", { method: "POST", body: { kind: f.kind.value, description: f.description.value, action: f.action.value } });
      toast("Reported. Thank you.");
      if (location.hash.startsWith("#/ops")) route();
    },
  });
}

async function incidentsTab(body) {
  const [list, emps] = await Promise.all([api("/incidents"), can("ops.manage") && can("hr.view") ? api("/employees") : []]);
  body.innerHTML = tableHtml(
    [["occurred_at", "When", "datetime"], ["k", "Type"], ["description", "What happened"], ["employee_name", "Staff involved"], ["action", "Action"], ["reported_by", "Reported by"], ["st", "Status", "html"]],
    list.map((i) => ({ ...i, k: INCIDENT_KINDS[i.kind], st: i.status === "open" ? (can("ops.manage") ? `<button class="btn small" data-inc="${i.id}">Follow up</button>` : badge("Open", "warn")) : badge(`Closed by ${i.closed_by}`, "ok") })),
    { empty: "No incidents reported." }
  );
  $$("[data-inc]", body).forEach((b) => b.addEventListener("click", () => {
    const i = list.find((x) => x.id === Number(b.dataset.inc));
    openDialog({
      title: "Follow up incident",
      body: `<p>${esc(i.description)}</p><label>Action taken <input name="action" value="${esc(i.action || "")}" /></label>
        ${emps.length ? `<label>Staff involved (only if it was their responsibility; counts in Employee of the Month) <select name="employee_id">${options(emps.map((e) => [e.id, e.full_name]), i.employee_id, { blank: "Nobody / not their fault" })}</select></label>` : ""}
        <label class="check"><input type="checkbox" name="close" /> Close the incident</label>`,
      onSubmit: async (f) => {
        await api(`/incidents/${i.id}`, { method: "PUT", body: { action: f.action.value, employee_id: f.employee_id ? f.employee_id.value : undefined, close: f.close.checked } });
        incidentsTab(body);
      },
    });
  }));
}
