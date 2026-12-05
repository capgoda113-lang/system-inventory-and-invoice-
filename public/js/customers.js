"use strict";
// Customers: loyalty members, points, vouchers and customer feedback.

const custTab = { tab: "list", q: "" };
const FB_KIND = { compliment: ["Compliment", "ok"], complaint: ["Complaint", "bad"], suggestion: ["Suggestion", ""] };
const BDAY_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const voucherValue = (v) => (v.value_type === "amount" && v.value ? fmtMoney(v.value) : v.value_type === "percent" && v.value ? `${fmtNum(v.value)}% off` : "");

registerView("customers", {
  title: "Customers",
  icon: "⭐",
  nav: true,
  order: 5.6,
  perm: "loyalty.use",
  async load(main, [kind, id]) {
    if (kind === "c" && id) return customerPage(main, Number(id));
    if (["list", "vouchers", "feedback"].includes(kind)) custTab.tab = kind;
    const tabs = [["list", "Members"], ["vouchers", "Vouchers"], ["feedback", "Feedback"]];
    main.innerHTML = `<div class="page-head"><h1>Customers</h1><span class="spacer"></span>
        <button class="btn" id="use-voucher">Use a voucher</button><button class="btn" id="add-fb">Add feedback</button>
        <button class="btn primary" id="new-cust">+ New member</button></div>
      <div class="chips">${tabs.map(([k, l]) => `<a class="chip ${custTab.tab === k ? "active" : ""}" href="#/customers/${k}">${l}</a>`).join("")}</div>
      <div id="c-body"><p class="muted">Loading…</p></div>`;
    $("#new-cust").addEventListener("click", () => customerDialog(null));
    $("#use-voucher").addEventListener("click", useVoucherDialog);
    $("#add-fb").addEventListener("click", () => feedbackDialog(null));
    const body = $("#c-body");
    return { list: customersTab, vouchers: vouchersTab, feedback: feedbackTab }[custTab.tab](body);
  },
});

async function customersTab(body) {
  const draw = async () => {
    const rows = await api(`/customers?q=${encodeURIComponent(custTab.q)}${custTab.bday ? "&birthday=1" : ""}`);
    $("#c-list", body).innerHTML = tableHtml(
      [["link", "Name", "html"], ["phone", "Phone"], ["tier", "Tier"], ["points", "Points", "num"], ["visits", "Visits", "num"], ["total_spend", "Spent", "money"], ["last_visit_at", "Last visit", "date"]],
      rows.map((c) => ({ ...c, link: `<a href="#/customers/c/${c.id}">${esc(c.name)}</a>${c.birthday_month === new Date().getMonth() + 1 ? " 🎂" : ""}` })),
      { empty: custTab.q ? "No one found. Check the number or add them as a new member." : "No members yet." }
    );
  };
  body.innerHTML = `<div class="filters"><input id="c-q" type="search" placeholder="Search by name, phone or referral code" value="${esc(custTab.q)}" />
      <label class="check"><input type="checkbox" id="c-bday" ${custTab.bday ? "checked" : ""} /> Birthday this month</label></div>
    <div id="c-list"><p class="muted">Loading…</p></div>`;
  let t;
  $("#c-q", body).addEventListener("input", (e) => {
    custTab.q = e.target.value.trim();
    clearTimeout(t);
    t = setTimeout(draw, 300);
  });
  $("#c-bday", body).addEventListener("change", (e) => {
    custTab.bday = e.target.checked;
    draw();
  });
  await draw();
}

function customerDialog(c) {
  openDialog({
    title: c ? `Edit ${c.name}` : "New member",
    body: `<label>Name <input name="name" required value="${esc(c?.name || "")}" /></label>
      <div class="row"><label>Phone <input name="phone" type="tel" inputmode="tel" value="${esc(c?.phone || "")}" placeholder="012-345 6789" /></label>
        <label>Email <input name="email" type="email" value="${esc(c?.email || "")}" /></label></div>
      <div class="row"><label>Birthday month <select name="birthday_month">${options(BDAY_MONTHS.map((m, i) => [i + 1, m]), c?.birthday_month, { blank: "Not given" })}</select></label>
        ${c ? "" : `<label>Referred by (their code) <input name="referred_code" placeholder="optional" /></label>`}</div>
      <label class="check"><input type="checkbox" name="marketing_consent" ${c?.marketing_consent ? "checked" : ""} /> Customer agrees to receive offers by WhatsApp / SMS / email</label>
      <label>Notes <input name="notes" value="${esc(c?.notes || "")}" placeholder="e.g. less sugar, allergic to nuts" /></label>
      <p class="muted">Only collect what the customer is happy to give. They can ask for their details to be removed at any time.</p>`,
    onSubmit: async (f) => {
      const b = { name: f.name.value, phone: f.phone.value, email: f.email.value, birthday_month: f.birthday_month.value, marketing_consent: f.marketing_consent.checked, notes: f.notes.value };
      if (!c) b.referred_code = f.referred_code.value;
      const r = await api(c ? `/customers/${c.id}` : "/customers", { method: c ? "PUT" : "POST", body: b });
      toast(c ? "Saved" : `Member added. Their referral code is ${r.referral_code}.`);
      go(`#/customers/c/${r.id}`);
    },
  });
}

async function customerPage(main, id) {
  const c = await api(`/customers/${id}`);
  const manage = can("loyalty.manage");
  const bdayNow = c.birthday_month === new Date().getMonth() + 1;
  main.innerHTML = `<div class="page-head"><a href="#/customers/list" class="btn ghost small">← Customers</a><h1>${esc(c.name)}</h1>
      ${c.tier ? badge(c.tier, "ok") : badge("Removed", "bad")}<span class="spacer"></span>
      ${c.active ? `<button class="btn ghost" id="edit">Edit</button>` : ""}</div>
    <div class="summary">
      <div class="tile"><div class="muted">Points now</div><strong>${fmtNum(c.points)}</strong></div>
      <div class="tile"><div class="muted">Visits</div><strong>${fmtNum(c.visits)}</strong></div>
      <div class="tile"><div class="muted">Total spent</div><strong>${fmtMoney(c.total_spend, 0)}</strong></div>
      <div class="tile"><div class="muted">Referral code</div><strong>${esc(c.referral_code || "—")}</strong></div>
    </div>
    <p class="muted">${esc(c.phone || "")} ${c.email ? "· " + esc(c.email) : ""} ${c.birthday_month ? "· Birthday in " + BDAY_MONTHS[c.birthday_month - 1] : ""}
      · Offers: ${c.marketing_consent ? "agreed" : "no"}${c.notes ? `<br>Note: ${esc(c.notes)}` : ""}</p>
    ${c.active ? `<div class="toolbar">
      <button class="btn primary" id="earn">Add a visit (points)</button>
      <button class="btn" id="redeem">Use points</button>
      ${bdayNow ? `<button class="btn" id="bday">🎂 Give birthday bonus</button>` : ""}
      <button class="btn" id="fb">Add feedback</button>
      ${manage ? `<button class="btn ghost" id="adjust">Adjust points</button><button class="btn ghost" id="gift">Give a voucher</button>` : ""}
      <span class="spacer"></span>${manage ? `<button class="btn ghost danger" id="forget">Remove their details</button>` : ""}</div>` : ""}
    <div class="grid-2"><div>
      <h2 class="section">Points history</h2>
      ${tableHtml([["created_at", "When", "date"], ["kindtxt", "Type"], ["points", "Points", "num"], ["spend", "Spent", "money"], ["note", "Note"], ["created_by", "By"]],
        c.history.map((h) => ({ ...h, kindtxt: { earn: "Visit", redeem: "Used", bonus: "Bonus", adjust: "Adjustment" }[h.kind] || h.kind })), { empty: "No points yet." })}
    </div><div>
      <h2 class="section">Vouchers</h2>
      ${tableHtml([["code", "Code"], ["description", "For"], ["val", "Value"], ["st", "Status", "html"], ["expires_on", "Expires", "date"]],
        c.vouchers.map((v) => ({ ...v, val: voucherValue(v), st: voucherBadge(v) })), { empty: "No vouchers." })}
      <h2 class="section">Feedback</h2>
      ${tableHtml([["created_at", "When", "date"], ["k", "Type", "html"], ["comment", "What they said"]],
        c.feedback.map((f) => ({ ...f, k: badge(...FB_KIND[f.kind]) })), { empty: "No feedback." })}
    </div></div>`;
  if (!c.active) return;
  $("#edit").addEventListener("click", () => customerDialog(c));
  $("#earn").addEventListener("click", () =>
    openDialog({
      title: `Visit: ${c.name}`,
      body: `<label>Amount spent (RM) <input name="spend" type="number" step="0.01" min="0.01" inputmode="decimal" required /></label>
        <label>Receipt number <input name="receipt_no" placeholder="optional" /></label>`,
      submitLabel: "Add points",
      onSubmit: async (f) => {
        const r = await api(`/customers/${id}/earn`, { method: "POST", body: { spend: f.spend.value, receipt_no: f.receipt_no.value } });
        toast(`${r.earned} points added. They now have ${r.points}.`);
        route();
      },
    })
  );
  $("#redeem").addEventListener("click", () => {
    const f = openDialog({
      title: `Use points: ${c.name}`,
      body: `<p class="muted">They have ${fmtNum(c.points)} points.</p>
        <div class="row"><label>Points to use <input name="points" type="number" min="1" max="${c.points}" required /></label>
          <label>For <input name="description" required placeholder="e.g. free Thai milk tea" /></label></div>
        <label class="check"><input type="checkbox" name="as_voucher" /> Give it as a voucher to use later</label>
        <label id="exp-field" hidden>Voucher expires <input type="date" name="expires_on" /></label>`,
      submitLabel: "Use points",
      onSubmit: async (form) => {
        const r = await api(`/customers/${id}/redeem`, { method: "POST", body: { points: form.points.value, description: form.description.value, as_voucher: form.as_voucher.checked, expires_on: form.expires_on.value } });
        toast(r.voucher ? `Voucher ${r.voucher.code} made` : `Done. ${r.points} points left.`);
        route();
      },
    });
    f.as_voucher.addEventListener("change", () => ($("#exp-field").hidden = !f.as_voucher.checked));
  });
  $("#bday")?.addEventListener("click", async () => {
    try {
      const r = await api(`/customers/${id}/birthday`, { method: "POST" });
      toast(`Happy birthday! They now have ${r.points} points.`);
      route();
    } catch (ex) {
      toast(ex.message, true);
    }
  });
  $("#fb").addEventListener("click", () => feedbackDialog(c));
  $("#adjust")?.addEventListener("click", () =>
    openDialog({
      title: `Adjust points: ${c.name}`,
      body: `<div class="row"><label>Points (+ to add, − to take away) <input name="points" type="number" required /></label><label>Reason <input name="note" required /></label></div>`,
      onSubmit: async (f) => {
        await api(`/customers/${id}/adjust`, { method: "POST", body: { points: f.points.value, note: f.note.value } });
        route();
      },
    })
  );
  $("#gift")?.addEventListener("click", () => issueVouchersDialog(c));
  $("#forget")?.addEventListener("click", async () => {
    if (!(await confirmDialog("Remove their details?", `This removes ${c.name}'s name, phone, email and birthday for good, and cancels unused vouchers. Their points history stays without their details. This can't be undone.`, { okLabel: "Remove" }))) return;
    await api(`/customers/${id}/forget`, { method: "POST" });
    toast("Details removed");
    go("#/customers/list");
  });
}

const voucherBadge = (v) =>
  v.status === "redeemed" ? badge("Used", "") : v.status === "cancelled" ? badge("Cancelled", "bad") : v.expired || (v.expires_on && v.expires_on < today()) ? badge("Expired", "bad") : badge("Ready", "ok");

function issueVouchersDialog(c) {
  openDialog({
    title: c ? `Give ${c.name} a voucher` : "Make vouchers",
    body: `<label>What it's for <input name="description" required placeholder="e.g. RM5 off any drink" /></label>
      <div class="row"><label>Type <select name="value_type">${options([["amount", "RM off"], ["percent", "% off"], ["item", "Free item"]], "amount")}</select></label>
        <label>Value <input name="value" type="number" step="0.01" /></label>
        <label>Minimum spend (RM) <input name="min_spend" type="number" step="0.01" /></label></div>
      <div class="row">${c ? "" : `<label>How many <input name="count" type="number" min="1" max="200" value="1" /></label><label>Code starts with <input name="prefix" maxlength="6" placeholder="e.g. RAYA" /></label>`}
        <label>Campaign <input name="campaign" placeholder="e.g. Hari Raya 2027" /></label>
        <label>Expires <input type="date" name="expires_on" /></label></div>`,
    submitLabel: "Make",
    onSubmit: async (f) => {
      const b = { description: f.description.value, value_type: f.value_type.value, value: f.value.value, min_spend: f.min_spend.value, campaign: f.campaign.value, expires_on: f.expires_on.value };
      if (c) b.customer_id = c.id;
      else Object.assign(b, { count: f.count.value, prefix: f.prefix.value });
      const made = await api("/vouchers", { method: "POST", body: b });
      toast(made.length === 1 ? `Voucher ${made[0].code} made` : `${made.length} vouchers made`);
      route();
    },
  });
}

function useVoucherDialog() {
  openDialog({
    title: "Use a voucher",
    body: `<label>Voucher code <input name="code" required autocapitalize="characters" /></label>`,
    submitLabel: "Check and use",
    onSubmit: async (f) => {
      const v = await api("/vouchers/redeem", { method: "POST", body: { code: f.code.value } });
      toast(`OK: ${v.description}${voucherValue(v) ? " (" + voucherValue(v) + ")" : ""}${v.min_spend ? `, min spend ${fmtMoney(v.min_spend)}` : ""}`);
      if (custTab.tab === "vouchers" && location.hash.startsWith("#/customers")) route();
    },
  });
}

async function vouchersTab(body) {
  const rows = await api("/vouchers");
  const manage = can("loyalty.manage");
  body.innerHTML = `${manage ? `<div class="toolbar"><span class="spacer"></span><button class="btn primary" id="make-v">+ Make vouchers</button></div>` : ""}
    ${tableHtml([["code", "Code"], ["description", "For"], ["val", "Value"], ["customer_name", "Customer"], ["campaign", "Campaign"], ["expires_on", "Expires", "date"], ["st", "Status", "html"], ["act", "", "html"]],
      rows.map((v) => ({ ...v, val: voucherValue(v), st: voucherBadge(v) + (v.redeemed_by ? `<div class="sub">${fmtDate(v.redeemed_at)} by ${esc(v.redeemed_by)}</div>` : ""),
        act: manage && v.status === "issued" ? `<button class="btn ghost small" data-cancel="${v.id}">Cancel</button>` : "" })),
      { empty: "No vouchers yet." })}`;
  $("#make-v")?.addEventListener("click", () => issueVouchersDialog(null));
  $$("[data-cancel]", body).forEach((b) => b.addEventListener("click", async () => {
    const reason = await confirmDialog("Cancel voucher?", "Points spent on it go back to the customer.", { okLabel: "Cancel voucher", input: "Reason" });
    if (reason === false) return;
    await api(`/vouchers/${b.dataset.cancel}/cancel`, { method: "POST", body: { reason } });
    vouchersTab(body);
  }));
}

async function feedbackDialog(c) {
  const staff = await api("/feedback-staff").catch(() => []);
  const f = openDialog({
    title: c ? `Feedback from ${c.name}` : "Add customer feedback",
    body: `<div class="row"><label>Type <select name="kind">${options(Object.entries(FB_KIND).map(([k, v]) => [k, v[0]]), "compliment")}</select></label>
        <label>Rating <select name="rating">${options([5, 4, 3, 2, 1].map((n) => [n, "★".repeat(n)]), "", { blank: "—" })}</select></label>
        <label>Where <select name="channel">${options(["In person", "Phone", "WhatsApp", "Google review", "Facebook / Instagram", "Grab / Foodpanda", "Other"], "In person")}</select></label></div>
      <label>What the customer said <textarea name="comment" rows="3" required></textarea></label>
      <label>Staff member they mentioned <select name="employee_id">${options(staff, "", { blank: "No one in particular" })}</select></label>
      <label id="rec-field" hidden>What we did to make it right <input name="recovery_action" placeholder="e.g. remade drink, gave RM5 voucher" /></label>
      ${can("loyalty.manage") ? `<label class="check"><input type="checkbox" name="verified" /> I have checked this is genuine (counts toward Employee of the Month)</label>` : ""}`,
    onSubmit: async (form) => {
      await api("/feedback", { method: "POST", body: { customer_id: c?.id, kind: form.kind.value, rating: form.rating.value, channel: form.channel.value, comment: form.comment.value,
        employee_id: form.employee_id.value, recovery_action: form.recovery_action.value, verified: form.verified?.checked } });
      toast(form.kind.value === "complaint" ? "Complaint saved. A manager will follow up." : "Thank you, saved");
      route();
    },
  });
  const toggle = () => ($("#rec-field").hidden = f.kind.value !== "complaint");
  f.kind.addEventListener("change", toggle);
}

async function feedbackTab(body) {
  const rows = await api("/feedback");
  const manage = can("loyalty.manage");
  body.innerHTML = tableHtml(
    [["created_at", "When", "date"], ["k", "Type", "html"], ["comment", "What they said"], ["customer_name", "Customer"], ["employee_name", "Staff"], ["st", "Status", "html"], ["act", "", "html"]],
    rows.map((f) => ({ ...f, k: badge(...FB_KIND[f.kind]) + (f.rating ? ` <span class="muted">${"★".repeat(f.rating)}</span>` : ""),
      comment: f.comment + (f.recovery_action ? ` — Fixed by: ${f.recovery_action}` : ""),
      st: f.status === "open" ? badge("Open", "bad") : f.kind === "complaint" ? badge(`Sorted${f.resolved_by ? " by " + f.resolved_by : ""}`, "ok") : f.verified ? badge("Checked", "ok") : "",
      act: manage ? `<button class="btn ghost small" data-fb="${f.id}">${f.status === "open" ? "Resolve" : "Edit"}</button>` : "" })),
    { empty: "No feedback yet." }
  );
  $$("[data-fb]", body).forEach((b) => b.addEventListener("click", async () => {
    const fb = rows.find((r) => r.id === Number(b.dataset.fb));
    const staff = await api("/feedback-staff");
    openDialog({
      title: fb.status === "open" ? "Resolve complaint" : "Edit feedback",
      body: `<p>${esc(fb.comment)}</p>
        <label>What we did to make it right <input name="recovery_action" value="${esc(fb.recovery_action || "")}" /></label>
        <label>Follow-up with the customer <input name="follow_up" value="${esc(fb.follow_up || "")}" /></label>
        <label>Staff member mentioned <select name="employee_id">${options(staff, fb.employee_id || "", { blank: "No one in particular" })}</select></label>
        <label class="check"><input type="checkbox" name="verified" ${fb.verified ? "checked" : ""} /> Checked as genuine (counts toward Employee of the Month)</label>
        ${fb.status === "open" ? `<label class="check"><input type="checkbox" name="resolve" checked /> Mark as sorted</label>` : ""}`,
      onSubmit: async (f) => {
        await api(`/feedback/${fb.id}`, { method: "PUT", body: { recovery_action: f.recovery_action.value, follow_up: f.follow_up.value, employee_id: f.employee_id.value, verified: f.verified.checked, resolve: !!f.resolve?.checked } });
        feedbackTab(body);
      },
    });
  }));
}
