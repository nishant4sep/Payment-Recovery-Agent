const { classifyFailure } = require("./classifier");
const { selectStrategy, MAX_ATTEMPTS } = require("./strategySelector");
const { executeStrategy } = require("./executor");
const { mulberry32 } = require("../scripts/generateData");

const STAGES = {
  OBSERVE: "OBSERVE",
  REASON: "REASON",
  DECIDE: "DECIDE",
  ACT: "ACT",
  VERIFY: "VERIFY",
};

function isoPlus(baseIso, minutes) {
  return new Date(new Date(baseIso).getTime() + minutes * 60000).toISOString();
}

function createAgent(db, { seed = 20260826 } = {}) {
  const rng = mulberry32(seed);

  const stmtPending = db.prepare(
    `SELECT t.*, c.repeat_customer, c.past_failed_attempts, c.alternate_method
     FROM transactions t JOIN customers c ON c.customer_id = t.customer_id
     WHERE t.status = 'pending'
     ORDER BY t.ts ASC LIMIT ?`
  );
  const logStmt = db.prepare(
    `INSERT INTO audit_trail (transaction_id, stage, attempt_number, real_ts, simulated_ts, summary, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  const updateStmt = db.prepare(
    `UPDATE transactions SET status=?, final_failure_reason=?, strategy_final=?, attempts_used=?, recovered_amount=? WHERE transaction_id=?`
  );

  function log(txnId, stage, attempt, simulatedTs, summary, detail) {
    logStmt.run(
      txnId,
      stage,
      attempt,
      new Date().toISOString(),
      simulatedTs,
      summary,
      JSON.stringify(detail)
    );
  }

  function processTransaction(txn) {
    let attemptsUsed = 0;
    let simTs = txn.ts;
    let finalReason = null;
    let finalStrategy = null;

    for (;;) {
      if (attemptsUsed >= MAX_ATTEMPTS) {
        log(txn.transaction_id, STAGES.DECIDE, attemptsUsed, simTs,
          `STOP RULE triggered: ${MAX_ATTEMPTS} recovery attempts exhausted - no further retries.`,
          { stop_rule: true, max_attempts: MAX_ATTEMPTS, rationale: "Prevent customer harassment and issuer penalties; mark as recovery_exhausted." });
        log(txn.transaction_id, STAGES.VERIFY, attemptsUsed, simTs,
          "Terminal state: recovery_exhausted.",
          { outcome: "recovery_exhausted", amount_recovered: 0 });
        updateStmt.run("recovery_exhausted", finalReason, finalStrategy, attemptsUsed, 0, txn.transaction_id);
        return { recovered: false };
      }

      log(txn.transaction_id, STAGES.OBSERVE, attemptsUsed + 1, simTs,
        `Failed payment observed: ₹${txn.amount} via ${txn.payment_method} | gateway code ${txn.gateway_code}`,
        {
          transaction_id: txn.transaction_id,
          amount: txn.amount,
          payment_method: txn.payment_method,
          gateway_code: txn.gateway_code,
          customer_id: txn.customer_id,
          repeat_customer: !!txn.repeat_customer,
          past_failed_attempts: txn.past_failed_attempts,
          alternate_method_on_file: txn.alternate_method,
        });

      const cls = classifyFailure({ gatewayCode: txn.gateway_code, paymentMethod: txn.payment_method });
      finalReason = cls.failureReason;
      log(txn.transaction_id, STAGES.REASON, attemptsUsed + 1, simTs,
        `Classified as ${cls.failureReason} (confidence ${(cls.confidence * 100).toFixed(0)}%)`,
        { failure_reason: cls.failureReason, confidence: cls.confidence, signals: cls.signals });

      const effectiveAlt =
        txn.alternate_method && txn.alternate_method !== txn.payment_method
          ? txn.alternate_method
          : null;
      const strat = selectStrategy({
        failureReason: cls.failureReason,
        attemptNumber: attemptsUsed + 1,
        alternateMethod: effectiveAlt,
      });
      finalStrategy = strat.strategy;
      log(txn.transaction_id, STAGES.DECIDE, attemptsUsed + 1, simTs,
        `Strategy: ${strat.label}`,
        {
          strategy: strat.strategy,
          action_type: strat.actionType,
          delay_minutes: strat.delayMinutes,
          success_probability: strat.successProbability,
          rationale: strat.rationale,
          stop_rule: false,
        });

      const exec = executeStrategy(strat, rng);
      attemptsUsed += 1;
      simTs = isoPlus(simTs, strat.delayMinutes);
      log(txn.transaction_id, STAGES.ACT, attemptsUsed, simTs, exec.narrative, {
        executed: strat.strategy,
        action_type: strat.actionType,
        probability_used: exec.probability,
        rng_roll: Number(exec.roll.toFixed(4)),
      });

      if (exec.recovered) {
        log(txn.transaction_id, STAGES.VERIFY, attemptsUsed, simTs,
          `Recovered ₹${txn.amount} on attempt ${attemptsUsed}.`,
          { outcome: "recovered", amount_recovered: txn.amount, attempts_used: attemptsUsed });
        updateStmt.run("recovered", finalReason, finalStrategy, attemptsUsed, txn.amount, txn.transaction_id);
        return { recovered: true };
      }

      log(txn.transaction_id, STAGES.VERIFY, attemptsUsed, simTs,
        `Attempt ${attemptsUsed} did not recover the payment - re-entering decision loop.`,
        { outcome: "failed", amount_recovered: 0, next_check: attemptsUsed < MAX_ATTEMPTS ? "retry with adjusted strategy" : "stop rule" });
    }
  }

  function run(limit) {
    const txns = stmtPending.all(limit && limit > 0 ? limit : -1);
    let recovered = 0;
    let exhausted = 0;
    let amountRecovered = 0;
    for (const txn of txns) {
      const res = processTransaction(txn);
      if (res.recovered) {
        recovered += 1;
        amountRecovered += txn.amount;
      } else {
        exhausted += 1;
      }
    }
    return {
      processed: txns.length,
      recovered,
      exhausted,
      amount_recovered: amountRecovered,
    };
  }

  return { run };
}

module.exports = { createAgent };
