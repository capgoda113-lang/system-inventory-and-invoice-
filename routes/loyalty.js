// Customers, loyalty points, vouchers and customer feedback (no POS: staff record visits at the counter).
const crypto = require("crypto");
const express = require("express");
const { pool, withTransaction } = require("../db");
const { HttpError, text, textOrNull, parseNumber, parseDate, round2, can, requirePerm, audit, getSettings, idParam } = require("../lib/core");

const router = express.Router();

const tierFor = (lifetime, tiers) =>
  [...(Array.isArray(tiers) ? tiers : [])].sort((a, b) => b.min - a.min).find((t) => lifetime >= t.min)?.name || "Member";
const phoneNorm = (p) => {
  const d = text(p).replace(/[^\d+]/g, "");
  return d ? (d.startsWith("+") ? d : d.startsWith("0") ? "+6" + d : d.startsWith("60") ? "+" + d : d) : null;
};
const newCode = (prefix) => prefix + crypto.randomBytes(4).toString("hex").toUpperCase().slice(0, 6);

async function withTier(rows) {
  const s = await getSettings();
  return rows.map((c) => ({ ...c, tier: c.active ? tierFor(c.lifetime_points, s.loyalty_tiers) : null }));
}

router.get("/customers", requirePerm("loyalty.use"), async (req, res) => {
  const q = text(req.query.q);
  const params = [];
  let where = "c.active";
  if (q) {
    params.push(`%${q.toLowerCase()}%`, phoneNorm(q) ? `%${phoneNorm(q).replace("+", "")}%` : "%%nomatch%%");
    where += ` AND (lower(c.name) LIKE $1 OR c.phone LIKE $2 OR lower(coalesce(c.email,'')) LIKE $1 OR upper(coalesce(c.referral_code,'')) = upper($3))`;
    params.push(q);
  }
  if (req.query.birthday === "1") where += " AND c.birthday_month = extract(month FROM current_date)";
  const { rows } = await pool.query(`SELECT c.* FROM customers c WHERE ${where} ORDER BY c.last_visit_at DESC NULLS LAST, lower(c.name) LIMIT 200`, params);
  res.json(await withTier(rows));
});

router.get("/customers/:id", requirePerm("loyalty.use"), async (req, res) => {
  const id = idParam(req.params.id);
  const { rows } = await pool.query("SELECT * FROM customers WHERE id = $1", [id]);
  if (!rows.length) throw new HttpError(404, "Customer not found");
  const [c] = await withTier(rows);
  c.history = (await pool.query("SELECT * FROM loyalty_tx WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 100", [id])).rows;
  c.vouchers = (await pool.query("SELECT * FROM vouchers WHERE customer_id = $1 ORDER BY issued_at DESC", [id])).rows;
  c.feedback = (await pool.query("SELECT * FROM feedback WHERE customer_id = $1 ORDER BY created_at DESC", [id])).rows;
  res.json(c);
});

router.post("/customers", requirePerm("loyalty.use"), async (req, res) => {
  const b = req.body || {};
  const name = text(b.name);
  if (!name) throw new HttpError(400, "Name is required");
  const s = await getSettings();
  const out = await withTransaction(async (db) => {
    let referrer = null;
    if (text(b.referred_code)) {
      referrer = (await db.query("SELECT id FROM customers WHERE upper(referral_code) = upper($1) AND active", [text(b.referred_code)])).rows[0];
      if (!referrer) throw new HttpError(400, "That referral code wasn't found");
    }
    const consent = !!b.marketing_consent;
    const { rows } = await db
      .query(
        `INSERT INTO customers (name, phone, email, birthday_month, marketing_consent, consent_at, referral_code, referred_by, notes)
         VALUES ($1,$2,$3,$4,$5,CASE WHEN $5 THEN now() END,$6,$7,$8) RETURNING *`,
        [name, phoneNorm(b.phone), textOrNull(b.email), Number(b.birthday_month) || null, consent, newCode("CC"), referrer?.id || null, textOrNull(b.notes)]
      )
      .catch((e) => Promise.reject(e.code === "23505" ? new HttpError(409, "A customer with that phone number already exists") : e));
    const bonus = Number(s.loyalty_referral_bonus) || 0;
    if (referrer && bonus) {
      for (const cid of [referrer.id, rows[0].id]) {
        await db.query("INSERT INTO loyalty_tx (customer_id, kind, points, note, created_by) VALUES ($1,'bonus',$2,$3,$4)", [cid, bonus, "Referral bonus", req.user.username]);
        await db.query("UPDATE customers SET points = points + $2, lifetime_points = lifetime_points + $2 WHERE id = $1", [cid, bonus]);
      }
    }
    await audit(db, req.user, "customer.create", "customer", rows[0].id, { referred: !!referrer });
    return rows[0];
  });
  res.status(201).json(out);
});

router.put("/customers/:id", requirePerm("loyalty.use"), async (req, res) => {
  const b = req.body || {};
  const { rows } = await pool
    .query(
      `UPDATE customers SET name = COALESCE($2, name), phone = $3, email = $4, birthday_month = $5,
         consent_at = CASE WHEN $6 AND NOT marketing_consent THEN now() ELSE consent_at END, marketing_consent = $6, notes = $7
       WHERE id = $1 AND active RETURNING *`,
      [idParam(req.params.id), textOrNull(b.name), phoneNorm(b.phone), textOrNull(b.email), Number(b.birthday_month) || null, !!b.marketing_consent, textOrNull(b.notes)]
    )
    .catch((e) => Promise.reject(e.code === "23505" ? new HttpError(409, "Another customer has that phone number") : e));
  if (!rows.length) throw new HttpError(404, "Customer not found");
  await audit(null, req.user, "customer.update", "customer", rows[0].id, { marketing_consent: rows[0].marketing_consent });
  res.json(rows[0]);
});

// Remove personal details on request (PDPA). Points history stays, without the person's details.
router.post("/customers/:id/forget", requirePerm("loyalty.manage"), async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE customers SET name = 'Removed customer', phone = NULL, email = NULL, birthday_month = NULL, marketing_consent = false, notes = NULL, active = false
     WHERE id = $1 RETURNING id`,
    [idParam(req.params.id)]
  );
  if (!rows.length) throw new HttpError(404, "Customer not found");
  await pool.query("UPDATE vouchers SET status = 'cancelled', cancel_reason = 'Customer removed' WHERE customer_id = $1 AND status = 'issued'", [rows[0].id]);
  await audit(null, req.user, "customer.forget", "customer", rows[0].id, null);
  res.json({ ok: true });
});

async function addPoints(db, customerId, kind, points, { spend = null, note = null, username }) {
  const { rows } = await db.query("SELECT * FROM customers WHERE id = $1 AND active FOR UPDATE", [customerId]);
  if (!rows.length) throw new HttpError(404, "Customer not found");
  if (rows[0].points + points < 0) throw new HttpError(400, `Only ${rows[0].points} points available`);
  await db.query("INSERT INTO loyalty_tx (customer_id, kind, points, spend, note, created_by) VALUES ($1,$2,$3,$4,$5,$6)", [customerId, kind, points, spend, note, username]);
  const { rows: upd } = await db.query(
    `UPDATE customers SET points = points + $2, lifetime_points = lifetime_points + GREATEST($2, 0) * ($3::text <> 'redeem')::int,
       visits = visits + ($3 = 'earn')::int, total_spend = total_spend + COALESCE($4::numeric, 0), last_visit_at = CASE WHEN $3 = 'earn' THEN now() ELSE last_visit_at END
     WHERE id = $1 RETURNING *`,
    [customerId, points, kind, spend]
  );
  return upd[0];
}

// A visit: points for the amount spent.
router.post("/customers/:id/earn", requirePerm("loyalty.use"), async (req, res) => {
  const spend = parseNumber(req.body?.spend, "amount spent", { required: true });
  if (!(spend > 0)) throw new HttpError(400, "Enter the amount spent");
  const s = await getSettings();
  const points = Math.floor(spend * (Number(s.loyalty_points_per_rm) || 1));
  const c = await withTransaction((db) => addPoints(db, idParam(req.params.id), "earn", points, { spend, note: textOrNull(req.body?.receipt_no), username: req.user.username }));
  await audit(null, req.user, "loyalty.earn", "customer", c.id, { spend, points });
  res.json({ ...c, earned: points });
});

// Redeem points: either plain points off, or for a voucher.
router.post("/customers/:id/redeem", requirePerm("loyalty.use"), async (req, res) => {
  const b = req.body || {};
  const points = Math.round(Number(b.points));
  if (!(points > 0)) throw new HttpError(400, "Enter the points to use");
  const description = text(b.description);
  if (!description) throw new HttpError(400, "Say what the points are for");
  const id = idParam(req.params.id);
  const out = await withTransaction(async (db) => {
    const c = await addPoints(db, id, "redeem", -points, { note: description, username: req.user.username });
    let voucher = null;
    if (b.as_voucher) {
      const { rows } = await db.query(
        `INSERT INTO vouchers (code, customer_id, description, value_type, value, points_cost, issued_by, expires_on, campaign)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'Points reward') RETURNING *`,
        [newCode("V"), id, description, ["amount", "percent", "item"].includes(b.value_type) ? b.value_type : "item", parseNumber(b.value, "value") ?? null, points,
          req.user.username, parseDate(b.expires_on, "expiry") || null]
      );
      voucher = rows[0];
    }
    await audit(db, req.user, "loyalty.redeem", "customer", id, { points, description });
    return { ...c, voucher };
  });
  res.json(out);
});

router.post("/customers/:id/adjust", requirePerm("loyalty.manage"), async (req, res) => {
  const points = Math.round(Number(req.body?.points));
  const note = text(req.body?.note);
  if (!points || !note) throw new HttpError(400, "Enter the points (+ or −) and a reason");
  const c = await withTransaction((db) => addPoints(db, idParam(req.params.id), "adjust", points, { note, username: req.user.username }));
  await audit(null, req.user, "loyalty.adjust", "customer", c.id, { points, note });
  res.json(c);
});

// Birthday bonus, once a year.
router.post("/customers/:id/birthday", requirePerm("loyalty.use"), async (req, res) => {
  const id = idParam(req.params.id);
  const s = await getSettings();
  const bonus = Number(s.loyalty_birthday_bonus) || 0;
  const out = await withTransaction(async (db) => {
    const { rows } = await db.query("SELECT birthday_month FROM customers WHERE id = $1 AND active", [id]);
    if (!rows.length) throw new HttpError(404, "Customer not found");
    if (rows[0].birthday_month !== new Date().getUTCMonth() + 1) throw new HttpError(400, "It isn't their birthday month");
    const got = await db.query("SELECT 1 FROM loyalty_tx WHERE customer_id = $1 AND note = 'Birthday bonus' AND extract(year FROM created_at) = extract(year FROM now())", [id]);
    if (got.rows.length) throw new HttpError(400, "Birthday bonus already given this year");
    return addPoints(db, id, "bonus", bonus, { note: "Birthday bonus", username: req.user.username });
  });
  res.json(out);
});

// ---------- vouchers ----------

router.get("/vouchers", requirePerm("loyalty.use"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT v.*, c.name AS customer_name, (v.status = 'issued' AND v.expires_on < current_date) AS expired
     FROM vouchers v LEFT JOIN customers c ON c.id = v.customer_id ORDER BY v.status = 'issued' DESC, v.issued_at DESC LIMIT 500`
  );
  res.json(rows);
});

router.post("/vouchers", requirePerm("loyalty.manage"), async (req, res) => {
  const b = req.body || {};
  const description = text(b.description);
  if (!description) throw new HttpError(400, "Describe the voucher");
  const count = Math.min(200, Math.max(1, Math.round(Number(b.count) || 1)));
  const out = await withTransaction(async (db) => {
    const made = [];
    for (let i = 0; i < count; i++) {
      const code = count === 1 && text(b.code) ? text(b.code).toUpperCase() : newCode(text(b.prefix).toUpperCase().slice(0, 6) || "V");
      const { rows } = await db
        .query(
          `INSERT INTO vouchers (code, customer_id, description, value_type, value, min_spend, campaign, issued_by, expires_on)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
          [code, Number(b.customer_id) || null, description, ["amount", "percent", "item"].includes(b.value_type) ? b.value_type : "amount", parseNumber(b.value, "value") ?? null,
            parseNumber(b.min_spend, "minimum spend") ?? null, textOrNull(b.campaign), req.user.username, parseDate(b.expires_on, "expiry") || null]
        )
        .catch((e) => Promise.reject(e.code === "23505" ? new HttpError(409, "That voucher code is already used") : e));
      made.push(rows[0]);
    }
    await audit(db, req.user, "voucher.issue", "voucher", made[0].id, { count, description, campaign: b.campaign });
    return made;
  });
  res.status(201).json(out);
});

router.post("/vouchers/redeem", requirePerm("loyalty.use"), async (req, res) => {
  const code = text(req.body?.code);
  const out = await withTransaction(async (db) => {
    const { rows } = await db.query("SELECT * FROM vouchers WHERE upper(code) = upper($1) FOR UPDATE", [code]);
    const v = rows[0];
    if (!v) throw new HttpError(404, "Voucher not found");
    if (v.status === "redeemed") throw new HttpError(400, `Already used on ${new Date(v.redeemed_at).toLocaleDateString("en-GB")} (by ${v.redeemed_by})`);
    if (v.status === "cancelled") throw new HttpError(400, "This voucher was cancelled");
    if (v.expires_on && v.expires_on < new Date().toISOString().slice(0, 10)) throw new HttpError(400, `Expired on ${v.expires_on}`);
    const { rows: upd } = await db.query("UPDATE vouchers SET status = 'redeemed', redeemed_by = $2, redeemed_at = now() WHERE id = $1 RETURNING *", [v.id, req.user.username]);
    await audit(db, req.user, "voucher.redeem", "voucher", v.id, { code: v.code });
    return upd[0];
  });
  res.json(out);
});

router.post("/vouchers/:id/cancel", requirePerm("loyalty.manage"), async (req, res) => {
  const out = await withTransaction(async (db) => {
    const { rows } = await db.query("UPDATE vouchers SET status = 'cancelled', cancel_reason = $2 WHERE id = $1 AND status = 'issued' RETURNING *", [idParam(req.params.id), textOrNull(req.body?.reason)]);
    if (!rows.length) throw new HttpError(400, "Only an unused voucher can be cancelled");
    // Points spent on a cancelled reward go back to the customer.
    if (rows[0].points_cost && rows[0].customer_id) {
      await addPoints(db, rows[0].customer_id, "adjust", rows[0].points_cost, { note: `Voucher ${rows[0].code} cancelled`, username: req.user.username });
    }
    await audit(db, req.user, "voucher.cancel", "voucher", rows[0].id, { reason: req.body?.reason });
    return rows[0];
  });
  res.json(out);
});

// ---------- feedback ----------

router.get("/feedback", requirePerm("loyalty.use"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT f.*, c.name AS customer_name, e.full_name AS employee_name FROM feedback f
     LEFT JOIN customers c ON c.id = f.customer_id LEFT JOIN employees e ON e.id = f.employee_id
     ORDER BY f.status = 'open' AND f.kind = 'complaint' DESC, f.created_at DESC LIMIT 300`
  );
  res.json(rows);
});

// Names only, so counter staff can credit a colleague in feedback.
router.get("/feedback-staff", requirePerm("loyalty.use"), async (req, res) => {
  const { rows } = await pool.query("SELECT id, coalesce(preferred_name, full_name) AS name FROM employees WHERE status = 'active' ORDER BY 2");
  res.json(rows);
});

router.post("/feedback", requirePerm("loyalty.use"), async (req, res) => {
  const b = req.body || {};
  const comment = text(b.comment);
  if (!comment) throw new HttpError(400, "Write what the customer said");
  const kind = ["compliment", "complaint", "suggestion"].includes(b.kind) ? b.kind : "compliment";
  const { rows } = await pool.query(
    `INSERT INTO feedback (customer_id, kind, rating, channel, comment, employee_id, verified, status, recovery_action, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [Number(b.customer_id) || null, kind, Number(b.rating) || null, textOrNull(b.channel), comment, Number(b.employee_id) || null,
      can(req.user.role, "loyalty.manage") && !!b.verified, kind === "complaint" ? "open" : "resolved", textOrNull(b.recovery_action), req.user.username]
  );
  await audit(null, req.user, "feedback.add", "feedback", rows[0].id, { kind, employee_id: rows[0].employee_id });
  res.status(201).json(rows[0]);
});

router.put("/feedback/:id", requirePerm("loyalty.manage"), async (req, res) => {
  const b = req.body || {};
  const { rows } = await pool.query(
    `UPDATE feedback SET recovery_action = COALESCE($2, recovery_action), follow_up = COALESCE($3, follow_up), verified = COALESCE($4, verified),
       employee_id = CASE WHEN $5::text IS NULL THEN employee_id ELSE NULLIF($5, '')::int END,
       status = CASE WHEN $6 THEN 'resolved' ELSE status END, resolved_by = CASE WHEN $6 THEN $7 ELSE resolved_by END, resolved_at = CASE WHEN $6 THEN now() ELSE resolved_at END
     WHERE id = $1 RETURNING *`,
    [idParam(req.params.id), textOrNull(b.recovery_action), textOrNull(b.follow_up), b.verified == null ? null : !!b.verified,
      b.employee_id === undefined ? null : String(b.employee_id ?? ""), !!b.resolve, req.user.username]
  );
  if (!rows.length) throw new HttpError(404, "Not found");
  await audit(null, req.user, b.resolve ? "feedback.resolve" : "feedback.update", "feedback", rows[0].id, b);
  res.json(rows[0]);
});

function addReports(REPORTS) {
  Object.assign(REPORTS, {
    loyalty_summary: {
      title: "Loyalty points and vouchers",
      perm: "loyalty.manage",
      dated: true,
      async run({ from, to }) {
        const { rows } = await pool.query(
          `SELECT to_char(d, 'YYYY-MM') AS month,
             (SELECT count(*)::int FROM customers WHERE to_char(created_at, 'YYYY-MM') = to_char(d, 'YYYY-MM')) AS new_members,
             (SELECT coalesce(sum(points), 0)::int FROM loyalty_tx WHERE kind IN ('earn','bonus') AND to_char(created_at, 'YYYY-MM') = to_char(d, 'YYYY-MM')) AS points_given,
             (SELECT coalesce(-sum(points), 0)::int FROM loyalty_tx WHERE kind = 'redeem' AND to_char(created_at, 'YYYY-MM') = to_char(d, 'YYYY-MM')) AS points_used,
             (SELECT coalesce(sum(spend), 0)::float FROM loyalty_tx WHERE kind = 'earn' AND to_char(created_at, 'YYYY-MM') = to_char(d, 'YYYY-MM')) AS member_spend,
             (SELECT count(*)::int FROM vouchers WHERE to_char(issued_at, 'YYYY-MM') = to_char(d, 'YYYY-MM')) AS vouchers_issued,
             (SELECT count(*)::int FROM vouchers WHERE status = 'redeemed' AND to_char(redeemed_at, 'YYYY-MM') = to_char(d, 'YYYY-MM')) AS vouchers_used
           FROM generate_series(date_trunc('month', $1::date), $2::date, '1 month') d ORDER BY 1`,
          [from, to]
        );
        const { rows: open } = await pool.query(
          `SELECT coalesce(sum(points), 0)::int AS points_out, (SELECT count(*)::int FROM vouchers WHERE status = 'issued' AND (expires_on IS NULL OR expires_on >= current_date)) AS open_vouchers,
                  (SELECT coalesce(sum(value), 0)::float FROM vouchers WHERE status = 'issued' AND value_type = 'amount' AND (expires_on IS NULL OR expires_on >= current_date)) AS open_value
           FROM customers WHERE active`
        );
        return {
          columns: [["month", "Month"], ["new_members", "New members", "num"], ["member_spend", "Member spend", "money"], ["points_given", "Points given", "num"], ["points_used", "Points used", "num"],
            ["vouchers_issued", "Vouchers issued", "num"], ["vouchers_used", "Vouchers used", "num"]],
          rows,
          note: `Now outstanding: ${open[0].points_out} points with members, ${open[0].open_vouchers} unused vouchers (RM${round2(open[0].open_value)} in cash-value vouchers).`,
        };
      },
    },
    customer_feedback: {
      title: "Customer feedback and complaints",
      perm: "loyalty.use",
      dated: true,
      async run({ from, to }) {
        const { rows } = await pool.query(
          `SELECT f.created_at::date AS day, f.kind, f.rating, f.channel, f.comment, e.full_name AS staff, f.status, f.recovery_action
           FROM feedback f LEFT JOIN employees e ON e.id = f.employee_id WHERE f.created_at::date BETWEEN $1 AND $2 ORDER BY f.created_at DESC`,
          [from, to]
        );
        return {
          columns: [["day", "Date", "date"], ["kind", "Type"], ["rating", "Stars", "num"], ["channel", "Where"], ["comment", "Comment"], ["staff", "Staff named"], ["status", "Status"], ["recovery_action", "What we did"]],
          rows,
        };
      },
    },
  });
}

module.exports = router;
module.exports.addReports = addReports;
