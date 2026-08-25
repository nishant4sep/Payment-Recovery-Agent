const { test } = require("node:test");
const assert = require("node:assert");
const Database = require("better-sqlite3");
const { classifyFailure } = require("../src/classifier");
const { selectStrategy, MAX_ATTEMPTS, STRATEGIES } = require("../src/strategySelector");
const { executeStrategy } = require("../src/executor");
const { generateAndLoad, generateDataset, mulberry32 } = require("../scripts/generateData");
const { ensureSchema } = require("../db");

test("classifier maps every canonical gateway code to the right reason", () => {
  const cases = [
    ["GW-5307-CARD_ISSUER-INSUFFICIENT_FUNDS", "card", "insufficient_funds"],
    ["UPI-BPR-RESP-INSUFFICIENT_BALANCE", "upi", "insufficient_funds"],
    ["NB-ERR-ACCT_LOW_BALANCE", "netbanking", "insufficient_funds"],
    ["GW-504-CARD_ISSUER_TIMEOUT", "card", "bank_timeout"],
    ["UPI-REM-TIMEOUT_PENDING_AT_BANK", "upi", "bank_timeout"],
    ["NB-TIMEOUT-BANK_PORTAL_NO_RESPONSE", "netbanking", "bank_timeout"],
    ["UPI-NPCI-ROUTE_UNAVAILABLE", "upi", "network_error"],
    ["GW-NET-ECONNRESET_PSP", "card", "network_error"],
    ["WLT-NET-SOCKET_TIMEOUT", "wallet", "network_error"],
    ["GW-5311-CARD_EXPIRED", "card", "card_expired"],
    ["GW-5302-CVV2_MISMATCH", "card", "wrong_cvv"],
    ["GW-5006-DO_NOT_HONOR", "card", "bank_declined"],
    ["NB-DECL-BANK_REFUSED_TRANSACTION", "netbanking", "bank_declined"],
    ["RISK-AUTO_BLOCK-FP_FLAGGED_REVIEW", "upi", "fraud_flag_false_positive"],
  ];
  for (const [code, method, expected] of cases) {
    const out = classifyFailure({ gatewayCode: code, paymentMethod: method });
    assert.strictEqual(out.failureReason, expected, `${code} => ${out.failureReason}`);
    assert.ok(out.confidence > 0 && out.confidence <= 1);
    assert.ok(out.signals.length >= 1);
  }
});

test("classifier falls back conservatively on unknown codes", () => {
  const out = classifyFailure({ gatewayCode: "GW-9999-MUMBLE", paymentMethod: "card" });
  assert.strictEqual(out.failureReason, "bank_declined");
  assert.ok(out.confidence < 0.5);
});

test("selector follows the required reason-to-strategy map", () => {
  const s = (reason, attempt, alt) =>
    selectStrategy({ failureReason: reason, attemptNumber: attempt, alternateMethod: alt });

  assert.strictEqual(s("insufficient_funds", 1, null).strategy, "retry_scheduled");
  assert.strictEqual(s("bank_timeout", 1, null).strategy, "retry_immediate");
  assert.strictEqual(s("network_error", 1, null).strategy, "retry_immediate");
  assert.strictEqual(s("card_expired", 1, null).strategy, "notify_update_method");
  assert.strictEqual(s("wrong_cvv", 1, null).actionType, "notify");
  assert.strictEqual(s("fraud_flag_false_positive", 1, "upi").strategy, "escalate_review");

  assert.strictEqual(s("bank_declined", 1, "upi").strategy, "retry_alternate");
  assert.strictEqual(s("bank_declined", 1, null).strategy, "notify_update_method");
  assert.strictEqual(s("bank_declined", 1, "upi").alternateMethodUsed, "upi");
});

test("stopping rule: selector refuses attempts beyond MAX_ATTEMPTS", () => {
  assert.strictEqual(MAX_ATTEMPTS, 3);
  for (let a = 1; a <= 3; a++) {
    assert.ok(selectStrategy({ failureReason: "network_error", attemptNumber: a, alternateMethod: null }));
  }
  assert.strictEqual(
    selectStrategy({ failureReason: "network_error", attemptNumber: 4, alternateMethod: null }),
    null
  );
});

test("executor is deterministic under a fixed seed", () => {
  const strat = selectStrategy({ failureReason: "bank_timeout", attemptNumber: 1, alternateMethod: null });
  const runOnce = () => {
    const rng = mulberry32(42);
    return [1, 2, 3].map(() => executeStrategy(strat, rng).recovered);
  };
  assert.deepStrictEqual(runOnce(), runOnce());
  const rng = mulberry32(42);
  const exec = executeStrategy(strat, rng);
  assert.strictEqual(exec.probability, strat.successProbability);
  assert.ok(exec.roll >= 0 && exec.roll < 1);
  assert.strictEqual(exec.recovered, exec.roll < exec.probability);
  assert.ok(typeof exec.narrative === "string");
});

test("generated dataset respects size, fields and distribution sanity", () => {
  const db = new Database(":memory:");
  ensureSchema(db);
  const res = generateAndLoad(db, { count: 124, seed: 20260825 });
  assert.strictEqual(res.transactions, 124);

  const rows = db.prepare("SELECT * FROM transactions").all();
  assert.strictEqual(rows.length, 124);
  for (const t of rows) {
    assert.match(t.transaction_id, /^txn_[A-Z1-9]{6}$/);
    assert.match(t.customer_id, /^cust_\d+$/);
    assert.ok(t.amount >= 99 && t.amount <= 29999);
    assert.ok(["card", "upi", "netbanking", "wallet"].includes(t.payment_method));
    assert.ok(!Number.isNaN(Date.parse(t.ts)));
    assert.strictEqual(t.status, "pending");
  }
  for (const t of rows) {
    if (["card_expired", "wrong_cvv"].includes(
      classifyFailure({ gatewayCode: t.gateway_code, paymentMethod: t.payment_method }).failureReason
    )) {
      assert.strictEqual(t.payment_method, "card");
    }
  }

  const counts = {};
  const ds = generateDataset({ count: 5000, seed: 7 });
  for (const t of ds.transactions) {
    const r = classifyFailure({ gatewayCode: t.gateway_code, paymentMethod: t.payment_method }).failureReason;
    counts[r] = (counts[r] || 0) + 1;
  }
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  assert.strictEqual(sorted[0][0], "insufficient_funds");
  assert.strictEqual(sorted[1][0], "bank_timeout");
});
