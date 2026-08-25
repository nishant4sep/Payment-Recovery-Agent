const express = require("express");
const path = require("path");
const { getDb } = require("./db");
const { generateAndLoad } = require("./scripts/generateData");
const { createAgent } = require("./src/agent");

const PORT = process.env.PORT || 3000;
const db = getDb();
const agent = createAgent(db);

const txnCount = db.prepare("SELECT COUNT(*) AS n FROM transactions").get().n;
if (txnCount === 0) {
  const res = generateAndLoad(db, {});
  console.log(`Empty database - seeded ${res.transactions} synthetic failed transactions.`);
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/metrics", (req, res) => {
  const totals = db.prepare(`
    SELECT
      COUNT(*) AS total_txns,
      COALESCE(SUM(amount), 0) AS at_risk,
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status = 'recovered' THEN 1 ELSE 0 END) AS recovered_count,
      SUM(CASE WHEN status = 'recovery_exhausted' THEN 1 ELSE 0 END) AS exhausted_count,
      SUM(CASE WHEN status != 'pending' THEN amount ELSE 0 END) AS processed_amount,
      SUM(CASE WHEN status = 'recovered' THEN recovered_amount ELSE 0 END) AS recovered_amount,
      SUM(attempts_used) AS total_attempts
    FROM transactions
  `).get();

  const byReason = db.prepare(`
    SELECT
      COALESCE(final_failure_reason, 'unclassified (pending)') AS reason,
      COUNT(*) AS count,
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status = 'recovered' THEN 1 ELSE 0 END) AS recovered,
      SUM(CASE WHEN status = 'recovery_exhausted' THEN 1 ELSE 0 END) AS exhausted,
      COALESCE(SUM(recovered_amount), 0) AS recovered_amount,
      SUM(CASE WHEN status != 'pending' THEN amount ELSE 0 END) AS processed_amount
    FROM transactions
    GROUP BY reason
    ORDER BY count DESC
  `).all().map(r => ({
    ...r,
    recovery_rate: r.processed_amount > 0 ? r.recovered_amount / r.processed_amount : null,
  }));

  const byStrategy = db.prepare(`
    SELECT
      strategy_final AS strategy,
      COUNT(*) AS count,
      SUM(CASE WHEN status = 'recovered' THEN 1 ELSE 0 END) AS recovered,
      COALESCE(SUM(recovered_amount), 0) AS recovered_amount
    FROM transactions
    WHERE strategy_final IS NOT NULL
    GROUP BY strategy_final
    ORDER BY count DESC
  `).all().map(r => ({ ...r, recovery_rate: r.count > 0 ? r.recovered / r.count : 0 }));

  const auditCount = db.prepare("SELECT COUNT(*) AS n FROM audit_trail").get().n;

  res.json({
    totals: {
      ...totals,
      recovery_rate:
        totals.processed_amount > 0 ? totals.recovered_amount / totals.processed_amount : null,
    },
    byReason,
    byStrategy,
    audit_entries: auditCount,
  });
});

app.get("/api/transactions", (req, res) => {
  const rows = db.prepare(`
    SELECT transaction_id, customer_id, amount, currency, ts, gateway_code, payment_method,
           status, final_failure_reason, strategy_final, attempts_used, recovered_amount
    FROM transactions ORDER BY ts DESC LIMIT 500
  `).all();
  res.json(rows);
});

app.get("/api/transactions/:id/audit", (req, res) => {
  const txn = db.prepare("SELECT * FROM transactions WHERE transaction_id = ?").get(req.params.id);
  if (!txn) return res.status(404).json({ error: "not found" });
  const trail = db.prepare(
    "SELECT * FROM audit_trail WHERE transaction_id = ? ORDER BY id ASC"
  ).all(req.params.id).map(row => ({ ...row, detail: JSON.parse(row.detail || "{}") }));
  res.json({ transaction: txn, trail });
});

app.get("/api/export/audit.csv", (req, res) => {
  const rows = db.prepare(`
    SELECT a.transaction_id, a.attempt_number, a.stage, a.simulated_ts, a.summary, a.detail
    FROM audit_trail a ORDER BY a.transaction_id, a.id ASC
  `).all();
  const flat = rows.map(r => {
    let d = {};
    try { d = JSON.parse(r.detail || "{}"); } catch {}
    return [
      r.transaction_id,
      r.attempt_number ?? "",
      r.stage,
      r.simulated_ts,
      d.failure_reason ?? "",
      d.strategy ?? "",
      d.success_probability ?? d.probability_used ?? "",
      d.outcome ?? (d.stop_rule ? "stop_rule_triggered" : ""),
      r.summary.replace(/"/g, '""'),
      (r.detail || "").replace(/"/g, '""'),
    ];
  });
  const esc = v => `"${String(v)}"`;
  const header = ["transaction_id", "attempt", "stage", "simulated_ts", "failure_reason", "strategy", "probability", "outcome", "summary", "detail_json"].join(",");
  const csv = [header, ...flat.map(cols => cols.map(esc).join(","))].join("\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", "attachment; filename=audit_trail.csv");
  res.send("\uFEFF" + csv);
});

app.post("/agent/run", (req, res) => {
  const limit = Number.isInteger(req.body?.limit) && req.body.limit > 0 ? req.body.limit : null;
  const pendingBefore = db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE status='pending'").get().n;
  if (pendingBefore === 0) return res.json({ ...{ processed: 0, recovered: 0, exhausted: 0, amount_recovered: 0 }, message: "No pending failed payments in the queue." });
  const summary = agent.run(limit);
  res.json(summary);
});

app.post("/demo/reset", (req, res) => {
  const out = generateAndLoad(db, {});
  res.json({ ...out, message: "Synthetic dataset regenerated." });
});

app.listen(PORT, () => {
  console.log(`Payment Recovery Agent running at http://localhost:${PORT}`);
});
