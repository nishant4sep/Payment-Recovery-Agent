const $ = (id) => document.getElementById(id);

const inr = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});

const STRATEGY_LABELS = {
  retry_scheduled: "Scheduled retry (24-48h payday window)",
  retry_immediate: "Immediate retry (short backoff)",
  notify_update_method: "Notify: update payment method",
  notify_reenter: "Notify: re-enter credentials",
  retry_alternate: "Retry via alternate method",
  escalate_review: "Escalate to manual review",
};

const STAGE_ORDER = ["OBSERVE", "REASON", "DECIDE", "ACT", "VERIFY"];

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));

function toast(msg, ms = 3500) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add("hidden"), ms);
}

async function api(path, opts) {
  const res = await fetch(path, opts);
  if (!res.ok) throw new Error(`${path} -> ${res.status}`);
  const ct = res.headers.get("content-type") || "";
  return ct.includes("json") ? res.json() : res.text();
}

async function loadMetrics() {
  const m = await api("/api/metrics");
  const t = m.totals;
  $("kpi-risk").textContent = inr.format(t.at_risk || 0);
  $("kpi-txns").textContent = `${t.total_txns} txns observed`;
  $("kpi-recovered").textContent = inr.format(t.recovered_amount || 0);
  $("kpi-recovered-n").textContent = `${t.recovered_count || 0} txns recovered · ${t.exhausted_count || 0} exhausted`;
  $("kpi-rate").textContent =
    t.recovery_rate == null ? "run the agent" : `${(t.recovery_rate * 100).toFixed(1)}%`;
  $("kpi-attempts").textContent = `${t.total_attempts || 0} recovery attempts made`;
  $("kpi-pending").textContent = `${t.pending} / ${t.exhausted_count || 0}`;
  $("kpi-audit").textContent = `${m.audit_entries} audit trail entries`;

  const chart = $("strategy-chart");
  if (!m.byStrategy.length) {
    chart.innerHTML = `<p class="sub">No strategies executed yet — hit “Process all”.</p>`;
  } else {
    chart.innerHTML = m.byStrategy
      .map((s) => {
        const pct = (s.recovery_rate * 100).toFixed(0);
        return `<div class="bar-row">
          <span class="bar-name" title="${esc(s.strategy)}">${esc(STRATEGY_LABELS[s.strategy] || s.strategy)}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
          <span class="bar-meta">${pct}% · ${s.recovered}/${s.count}</span>
        </div>`;
      })
      .join("");
  }

  const tbody = $("reason-table tbody");
  tbody.innerHTML = m.byReason
    .map(
      (r) => `<tr>
        <td><span class="chip reason-${esc(r.reason)}">${esc(r.reason.replaceAll("_", " "))}</span></td>
        <td class="num">${r.count}</td>
        <td class="num">${r.recovered}</td>
        <td class="num">${inr.format(r.recovered_amount)}</td>
        <td class="num">${r.recovery_rate == null ? "—" : (r.recovery_rate * 100).toFixed(1) + "%"}</td>
      </tr>`
    )
    .join("");
}

async function loadTxns() {
  const rows = await api("/api/transactions");
  $("txn-table tbody").innerHTML = rows
    .map(
      (t) => `<tr data-id="${esc(t.transaction_id)}">
        <td><code>${esc(t.transaction_id)}</code><br/><span class="sub">${new Date(t.ts).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}</span></td>
        <td class="num">${inr.format(t.amount)}</td>
        <td>${esc(t.payment_method)}</td>
        <td><code>${esc(t.gateway_code)}</code></td>
        <td>${t.final_failure_reason ? `<span class="chip reason-${esc(t.final_failure_reason)}">${esc(t.final_failure_reason.replaceAll("_", " "))}</span>` : `<span class="sub">—</span>`}</td>
        <td>${t.strategy_final ? esc(STRATEGY_LABELS[t.strategy_final] || t.strategy_final) : `<span class="sub">—</span>`}</td>
        <td class="num">${t.attempts_used || "—"}</td>
        <td><span class="status ${esc(t.status)}">${esc(t.status)}</span></td>
        <td class="num">${t.recovered_amount ? inr.format(t.recovered_amount) : "—"}</td>
      </tr>`
    )
    .join("");
}

const DETAIL_LABELS = {
  transaction_id: "txn", amount: "amount", payment_method: "method",
  gateway_code: "gateway code", customer_id: "customer", repeat_customer: "repeat customer",
  past_failed_attempts: "past failures", alternate_method_on_file: "alt method on file",
  failure_reason: "diagnosis", confidence: "confidence", signals: "signals",
  strategy: "strategy key", action_type: "action", delay_minutes: "delay (min)",
  success_probability: "success probability", rationale: "why this strategy",
  stop_rule: "stop rule", max_attempts: "max attempts", executed: "executed",
  probability_used: "probability used", rng_roll: "simulated dice roll",
  outcome: "outcome", amount_recovered: "₹ recovered", attempts_used: "attempts used",
  next_check: "next step",
};

function renderDetail(d) {
  const entries = Object.entries(d).filter(([, v]) => v !== null && v !== undefined && v !== "");
  if (!entries.length) return "";
  const rows = entries
    .map(([k, v]) => {
      let val = v;
      if (typeof v === "number" && /probability|confidence/.test(k)) val = `${(v * 100).toFixed(0)}%`;
      if (Array.isArray(v)) val = v.map((x) => `• ${esc(x)}`).join("<br/>");
      else if (typeof v === "object") val = `<code>${esc(JSON.stringify(v))}</code>`;
      else val = esc(val);
      return `<dt>${esc(DETAIL_LABELS[k] || k)}</dt><dd>${val}</dd>`;
    })
    .join("");
  return `<div class="detail"><dl>${rows}</dl></div>`;
}

function stageClass(row) {
  if (row.stage === "VERIFY")
    return row.detail.outcome === "recovered" ? "stage-VERIFY ok" : "stage-VERIFY bad";
  return `stage-${row.stage}`;
}

async function openTrail(id) {
  const { transaction: txn, trail } = await api(`/api/transactions/${id}/audit`);
  $("drawer-title").innerHTML = `Trail · <code>${esc(txn.transaction_id)}</code>`;
  $("drawer-sub").textContent =
    `${inr.format(txn.amount)} via ${txn.payment_method} · status: ${txn.status}` +
    (txn.final_failure_reason ? ` · diagnosed: ${txn.final_failure_reason}` : "");

  let html = "";
  let currentAttempt = null;
  for (const row of trail) {
    if (row.attempt_number !== currentAttempt) {
      currentAttempt = row.attempt_number;
      html += `<div class="attempt-title">Attempt ${row.attempt_number === null ? "—" : row.attempt_number}</div><div class="attempt-block">`;
    }
    html += `<div class="stage-row ${stageClass(row)}">
      <span class="stage-dot"></span>
      <span class="stage-badge">${row.stage}</span>
      <div class="stage-summary">${esc(row.summary)}</div>
      <div class="stage-time">⏱ simulated ${new Date(row.simulated_ts).toLocaleString("en-IN")}</div>
      ${renderDetail(row.detail)}
    </div>`;
  }
  if (!trail.length) html = `<p class="sub">Agent has not processed this transaction yet.</p>`;
  $("trail").innerHTML = html;
  $("drawer").classList.remove("hidden");
}

function setBusy(b) {
  ["btn-run10", "btn-runall", "btn-reset"].forEach((id) => ($(id).disabled = b));
}

async function runAgent(limit) {
  setBusy(true);
  try {
    const s = await api("/agent/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit }),
    });
    if (s.processed === 0) toast(s.message || "Queue already clear.");
    else
      toast(`Processed ${s.processed} → ✅ ${s.recovered} recovered (${inr.format(s.amount_recovered)}) · ⛔ ${s.exhausted} exhausted`);
    await Promise.all([loadMetrics(), loadTxns()]);
  } catch (e) {
    toast(`Error: ${e.message}`);
  } finally {
    setBusy(false);
  }
}

async function resetDemo() {
  if (!confirm("Regenerate the synthetic dataset? All recovery results will be cleared.")) return;
  setBusy(true);
  try {
    const r = await api("/demo/reset", { method: "POST" });
    toast(`Reset: ${r.transactions} failed payments queued.`);
    await Promise.all([loadMetrics(), loadTxns()]);
  } finally {
    setBusy(false);
  }
}

$("btn-run10").addEventListener("click", () => runAgent(10));
$("btn-runall").addEventListener("click", () => runAgent(null));
$("btn-reset").addEventListener("click", resetDemo);
$("btn-export").addEventListener("click", () => (window.location.href = "/api/export/audit.csv"));
$("drawer-close").addEventListener("click", () => $("drawer").classList.add("hidden"));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("drawer").classList.add("hidden");
});
$("txn-table").addEventListener("click", (e) => {
  const tr = e.target.closest("tr[data-id]");
  if (tr) openTrail(tr.dataset.id);
});

Promise.all([loadMetrics(), loadTxns()]).catch((e) => toast(`Load error: ${e.message}`));
