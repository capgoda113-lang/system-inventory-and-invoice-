"use strict";
// Employee of the Month: scores from evidence, manager review, staff corrections, approval and history.

const CAT_SHORT = { attendance: "Attend.", service: "Service", teamwork: "Team", quality: "Quality", productivity: "Product.", initiative: "Initiative", manager: "Manager" };
const shortFlag = (f) => (f.startsWith("No score yet for:") ? `${f.split(",").length} to score by a manager` : f);
const catScore = (s, k) => s.manual?.[k]?.score ?? s.auto?.[k]?.score;

registerView("eotm", {
  title: "Employee of the Month",
  icon: "🏆",
  nav: true,
  order: 7.5,
  perm: "eotm.view",
  async load(main, [id]) {
    if (id) return eotmPeriodPage(main, Number(id));
    const d = await api("/eotm");
    const lastMonth = new Date(Date.now() + 8 * 3600e3);
    lastMonth.setUTCDate(1);
    lastMonth.setUTCMonth(lastMonth.getUTCMonth() - 1);
    main.innerHTML = `<div class="page-head"><h1>Employee of the Month</h1><span class="spacer"></span>
        ${can("eotm.score") ? `<button class="btn primary" id="start">+ Start a month</button>` : ""}</div>
      <p class="muted">Scores come from what's already in the system (attendance, customer feedback, colleague nominations, checklists, incidents, roster, training).
        A manager fills in anything with no evidence and must write a reason. Weights: ${Object.entries(d.weights || {}).map(([k, w]) => `${esc(d.categories[k] || k)} ${w}%`).join(", ")}.</p>
      ${tableHtml([["link", "Month", "html"], ["st", "Status", "html"], ["staff", "Staff scored", "num"], ["winner_name", "Winner"], ["award", "Award"]],
        d.periods.map((p) => ({ ...p, link: `<a href="#/eotm/${p.id}">${monthName(p.period)}</a>`, st: p.status === "approved" ? badge("Approved", "ok") : badge("Under review", "warn") })),
        { empty: "No months yet. Start one at the end of the month." })}`;
    $("#start")?.addEventListener("click", () =>
      openDialog({
        title: "Start a month",
        body: `<label>Month <input type="month" name="period" required value="${lastMonth.toISOString().slice(0, 7)}" /></label>
          <p class="muted">Everyone who worked that month gets scored from the evidence. You can re-check the scores later if more records come in.</p>`,
        submitLabel: "Start",
        onSubmit: async (f) => {
          const p = await api("/eotm", { method: "POST", body: { period: f.period.value } });
          go(`#/eotm/${p.id}`);
        },
      })
    );
  },
});

async function eotmPeriodPage(main, id) {
  const p = await api(`/eotm/${id}`);
  const open = p.status === "review";
  const cats = Object.keys(p.categories);
  const groups = {};
  p.scores.forEach((s) => (groups[s.role_group || "Other"] ||= []).push(s));
  const winnerRow = p.scores.find((s) => s.employee_id === p.winner_employee_id);
  main.innerHTML = `<div class="page-head"><a href="#/eotm" class="btn ghost small">← Employee of the Month</a><h1>${monthName(p.period)}</h1>
      ${open ? badge("Under review", "warn") : badge("Approved", "ok")}<span class="spacer"></span>
      ${open && can("eotm.score") ? `<button class="btn" id="rescore">Re-check scores</button>` : ""}
      ${open && can("eotm.approve") ? `<button class="btn primary" id="approve">Choose the winner</button>` : ""}</div>
    ${!open ? `<div class="card"><h2>🏆 ${esc(winnerRow?.preferred_name || winnerRow?.full_name || "")}</h2><p>${esc(p.announcement || "")}</p>
      ${p.award ? `<p><strong>Award:</strong> ${esc(p.award)}</p>` : ""}${p.tie_break_note ? `<p class="muted">Panel's note: ${esc(p.tie_break_note)}</p>` : ""}
      <p class="muted">Approved by ${esc(p.approved_by)} on ${fmtDate(p.approved_at)}</p></div>` : ""}
    ${p.tie ? `<div class="card warn-card"><p>⚠️ There is a tie at the top. The order below already uses the tie-break (customer service + SOP, then teamwork). If still tied, the panel decides and writes the reason when approving.</p></div>` : ""}
    ${Object.entries(groups).map(([g, rows]) => `<h2 class="section">${esc(g)}</h2>${tableHtml(
      [["name", "Staff", "html"], ...cats.map((k) => [k, CAT_SHORT[k] || p.categories[k], "numhtml"]), ["total", "Total", "numhtml"], ["act", "", "html"]],
      rows.map((s, i) => ({
        name: `${i === 0 && s.total != null && !s.provisional ? "🥇 " : ""}<strong>${esc(s.full_name)}</strong>${s.provisional ? " " + badge("Provisional", "warn") : ""}${s.correction && !s.correction.answer ? " " + badge("Asked for a correction", "bad") : ""}
          ${(s.flags || []).length ? `<div class="sub">${s.flags.map((f) => esc(shortFlag(f))).join("<br>")}</div>` : ""}`,
        ...Object.fromEntries(cats.map((k) => { const v = catScore(s, k); return [k, v == null ? '<span class="muted">–</span>' : `${v}${s.manual?.[k] ? "*" : ""}`]; })),
        total: s.total == null ? "–" : `<strong>${fmtNum(s.total)}</strong>`,
        act: `<button class="btn ghost small" data-emp="${s.employee_id}">${open && can("eotm.score") ? "Review" : "Details"}</button>`,
      }))
    )}`).join("")}
    <p class="muted">* = set by a manager, with a reason. Provisional = joined less than the minimum days, or left during the month: shown, but can't win.</p>
    <h2 class="section">Nominations from colleagues</h2>
    ${tableHtml([["nominee", "Nominated"], ["reason", "Why"], ["nominator", "From"]], p.nominations, { empty: "No nominations for this month." })}`;

  $("#rescore")?.addEventListener("click", async () => {
    await api(`/eotm/${id}/rescore`, { method: "POST" });
    toast("Scores re-checked");
    route();
  });
  $$("[data-emp]", main).forEach((b) => b.addEventListener("click", () => scoreDialog(p, p.scores.find((s) => s.employee_id === Number(b.dataset.emp)))));
  $("#approve")?.addEventListener("click", () => {
    const eligible = p.scores.filter((s) => !s.provisional && s.total != null);
    openDialog({
      title: `Winner for ${monthName(p.period)}`,
      body: `<label>Winner <select name="winner">${options(eligible.map((s) => [s.employee_id, `${s.full_name} (${fmtNum(s.total)})`]), eligible[0]?.employee_id)}</select></label>
        <label>Panel's note ${p.tie ? "(needed: there is a tie)" : "(needed if you don't pick the top score)"} <textarea name="tie_break_note" rows="2"></textarea></label>
        <label>Award <input name="award" placeholder="e.g. RM100 cash + certificate" /></label>
        <label>Announcement <textarea name="announcement" rows="3" placeholder="Leave blank for a standard congratulations message"></textarea></label>
        <p class="muted">Once approved, the month is locked and the winner shows to all staff on "My work".</p>`,
      submitLabel: "Approve",
      onSubmit: async (f) => {
        await api(`/eotm/${id}/approve`, { method: "POST", body: { winner_employee_id: f.winner.value, tie_break_note: f.tie_break_note.value, award: f.award.value, announcement: f.announcement.value } });
        toast("Approved. Congratulations!");
        route();
      },
    });
  });
}

function scoreDialog(p, s) {
  const edit = p.status === "review" && can("eotm.score");
  const cats = Object.entries(p.categories);
  openDialog({
    title: `${s.full_name}: ${monthName(p.period)}`,
    wide: true,
    body: `${s.correction ? `<div class="card warn-card"><p><strong>They asked:</strong> ${esc(s.correction.text)}</p>
        ${s.correction.answer ? `<p><strong>Answer:</strong> ${esc(s.correction.answer)} <span class="muted">(${esc(s.correction.answered_by || "")})</span></p>` : ""}
        ${edit ? `<label>Your answer <input name="correction_answer" value="${esc(s.correction.answer || "")}" /></label>` : ""}</div>` : ""}
      <div class="table-wrap"><table><thead><tr><th>Category</th><th>Weight</th><th>From records</th><th>${edit ? "Manager score (0–100) and reason" : "Manager"}</th></tr></thead><tbody>
      ${cats.map(([k, name]) => {
        const a = s.auto?.[k] || {};
        const m = s.manual?.[k];
        return `<tr><td><strong>${esc(name)}</strong></td><td>${fmtNum(p.weights?.[k] || 0)}%</td>
          <td>${a.score == null ? '<span class="muted">–</span>' : a.score}<div class="sub">${esc(a.evidence || "")}</div></td>
          <td>${edit ? `<div class="row"><input name="s_${k}" type="number" min="0" max="100" style="max-width:6em" value="${m?.score ?? ""}" />
              <input name="r_${k}" style="min-width:14em;flex:1" placeholder="Reason (needed)" value="${esc(m?.reason || "")}" /></div>`
            : m ? `${m.score}<div class="sub">${esc(m.reason)}${m.by ? ` (${esc(m.by)})` : ""}</div>` : ""}</td></tr>`;
      }).join("")}
      </tbody></table></div>
      <p><strong>Total: ${s.total == null ? "–" : fmtNum(s.total)}</strong>${(s.flags || []).length ? `<br><span class="muted">${s.flags.map(esc).join("<br>")}</span>` : ""}</p>
      ${edit ? `<p class="muted">Leave a manager score blank to use the score from records. You can't score yourself.</p>` : ""}`,
    submitLabel: "Save scores",
    onSubmit: edit
      ? async (f) => {
          const manual = {};
          for (const [k] of cats) manual[k] = f[`s_${k}`].value === "" ? null : { score: f[`s_${k}`].value, reason: f[`r_${k}`].value };
          const body = { manual };
          if (f.correction_answer) body.correction_answer = f.correction_answer.value;
          await api(`/eotm/${p.id}/scores/${s.employee_id}`, { method: "PUT", body });
          toast("Saved");
          route();
        }
      : null,
    cancelLabel: edit ? "Cancel" : "Close",
  });
}

/** "My work" section: recent winners, nominate a colleague, own scores and corrections. */
async function myEotmSection(el) {
  const d = await api("/me/eotm").catch(() => null);
  if (!d) return;
  const cats = d.categories || {};
  el.innerHTML = `<h2 class="section">🏆 Employee of the Month</h2>
    ${d.winners.length ? `<div class="card"><strong>${esc(d.winners[0].winner)}</strong> — ${monthName(d.winners[0].period)}<p>${esc(d.winners[0].announcement || "")}</p>
      ${d.winners.length > 1 ? `<p class="muted">Before: ${d.winners.slice(1, 6).map((w) => `${esc(w.winner)} (${monthName(w.period)})`).join(", ")}</p>` : ""}</div>` : ""}
    ${d.colleagues.length ? (d.my_nomination
      ? `<p>This month you nominated <strong>${esc(d.my_nomination.nominee)}</strong>. Thank you!</p>`
      : `<button class="btn" id="nominate">Nominate a colleague for ${monthName(d.month)}</button>`) : ""}
    ${d.scores.length ? `<h3>My scores</h3>${tableHtml([["m", "Month"], ["total", "Total", "num"], ["st", "", "html"], ["act", "", "html"]],
      d.scores.map((s) => ({ m: monthName(s.period), total: s.total,
        st: (s.status === "approved" ? badge("Final", "ok") : badge("Under review", "warn")) + (s.provisional ? " " + badge("Provisional", "warn") : ""),
        act: `<button class="btn ghost small" data-my="${s.id}">See breakdown</button>` })))}` : ""}`;
  $("#nominate", el)?.addEventListener("click", () =>
    openDialog({
      title: "Nominate a colleague",
      body: `<label>Who <select name="nominee_id">${options(d.colleagues, "")}</select></label>
        <label>What did they do? <textarea name="reason" rows="3" required placeholder="e.g. Stayed late to help clean the kitchen when we were short-staffed"></textarea></label>
        <p class="muted">One nomination per month. Managers see who nominated whom.</p>`,
      submitLabel: "Nominate",
      onSubmit: async (f) => {
        await api("/me/eotm/nominate", { method: "POST", body: { nominee_id: f.nominee_id.value, reason: f.reason.value } });
        toast("Thank you for your nomination!");
        route();
      },
    })
  );
  $$("[data-my]", el).forEach((b) => b.addEventListener("click", () => {
    const s = d.scores.find((x) => x.id === Number(b.dataset.my));
    openDialog({
      title: `My scores: ${monthName(s.period)}`,
      wide: true,
      body: `${tableHtml([["c", "Category"], ["sc", "Score", "numhtml"], ["why", "Why"]],
          Object.entries(cats).map(([k, name]) => {
            const m = s.manual?.[k];
            const a = s.auto?.[k] || {};
            return { c: name, sc: m ? m.score : a.score ?? "–", why: m ? `Manager: ${m.reason}` : a.evidence || "" };
          }))}
        <p><strong>Total: ${s.total == null ? "–" : fmtNum(s.total)}</strong></p>
        ${s.correction ? `<p><strong>You asked:</strong> ${esc(s.correction.text)}${s.correction.answer ? `<br><strong>Answer:</strong> ${esc(s.correction.answer)}` : "<br><span class=\"muted\">Waiting for an answer</span>"}</p>` : ""}
        ${s.status === "review" ? `<label>Something wrong? Tell your manager <input name="text" placeholder="e.g. I was on approved leave on the 12th" /></label>` : ""}`,
      submitLabel: "Send",
      cancelLabel: "Close",
      onSubmit: s.status === "review"
        ? async (f) => {
            if (!f.text.value.trim()) return;
            await api(`/me/eotm/${s.id}/correction`, { method: "POST", body: { text: f.text.value } });
            toast("Sent to your manager");
            route();
          }
        : null,
    });
  }));
}
