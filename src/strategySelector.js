const MAX_ATTEMPTS = 3;

const STRATEGIES = {
  retry_scheduled: {
    label: "Scheduled retry (24-48h payday window)",
    actionType: "retry",
  },
  retry_immediate: {
    label: "Immediate retry (short backoff)",
    actionType: "retry",
  },
  notify_update_method: {
    label: "Notify customer to update payment method",
    actionType: "notify",
  },
  notify_reenter: {
    label: "Notify customer to re-enter credentials",
    actionType: "notify",
  },
  retry_alternate: {
    label: "Retry via alternate method on file",
    actionType: "retry",
  },
  escalate_review: {
    label: "Escalate to manual review queue",
    actionType: "escalate",
  },
};

function pick(strategyKey, attempt, alternateMethod, probability, delayMinutes, rationale) {
  return {
    strategy: strategyKey,
    label: STRATEGIES[strategyKey].label,
    actionType: STRATEGIES[strategyKey].actionType,
    attemptNumber: attempt,
    successProbability: probability,
    delayMinutes,
    alternateMethodUsed:
      strategyKey === "retry_alternate" ? alternateMethod : null,
    rationale,
  };
}

function selectStrategy({ failureReason, attemptNumber, alternateMethod }) {
  if (attemptNumber > MAX_ATTEMPTS) return null;
  const alt = alternateMethod && alternateMethod !== "none" ? alternateMethod : null;
  const a = attemptNumber;

  switch (failureReason) {
    case "insufficient_funds": {
      if (a === 1)
        return pick(
          "retry_scheduled", a, alt, 0.55, 2160,
          "Balance shortfall is timing-dependent; schedule retry inside the 24-48h payday window instead of burning an immediate attempt."
        );
      if (a === 2)
        return pick(
          "retry_scheduled", a, alt, 0.35, 1440,
          "First payday-window retry failed; one more scheduled retry next day before giving up."
        );
      return pick(
        "retry_scheduled", a, alt, 0.25, 1440,
        "Final allowed attempt under the stopping rule; last scheduled retry at lower expected success."
      );
    }

    case "bank_timeout":
    case "network_error": {
      const probs = [0.6, 0.42, 0.28];
      const reasonNote =
        failureReason === "bank_timeout"
          ? "Issuer timeout is usually transient; rails likely healthy again within minutes"
          : "Network drop is transient; immediate short-backoff retry has high historical success";
      return pick(
        "retry_immediate", a, alt, probs[a - 1], a === 1 ? 5 : 15 * a,
        `${reasonNote}; retrying immediately (attempt ${a} of ${MAX_ATTEMPTS}).`
      );
    }

    case "card_expired": {
      if (a === 1)
        return pick(
          "notify_update_method", a, alt, 0.35, 2880,
          "Same card can never succeed; do not retry it. Notify customer to update their payment method instead."
        );
      if (alt)
        return pick(
          "retry_alternate", a, alt, a === 2 ? 0.45 : 0.35, 60,
          `Customer has ${alt} on file; charge that instead of waiting on the expired card.`
        );
      return pick(
        "notify_update_method", a, alt, a === 2 ? 0.25 : 0.18, 1440,
        "No alternate method on file; re-notify customer to update payment details."
      );
    }

    case "wrong_cvv": {
      if (a === 1)
        return pick(
          "notify_reenter", a, alt, 0.45, 120,
          "Credential typo cannot self-heal; alert customer immediately to re-enter CVV. No blind auto-retry."
        );
      return pick(
        "retry_immediate", a, alt, a === 2 ? 0.35 : 0.22, 30,
        `Customer was advised to correct credentials; controlled retry ${a} of ${MAX_ATTEMPTS}.`
      );
    }

    case "bank_declined": {
      if (a === 1 && alt)
        return pick(
          "retry_alternate", a, alt, 0.5, 30,
          `Issuer declined without sub-code; routing through alternate method (${alt}) on file beats guessing at the same rail.`
        );
      if (a === 1)
        return pick(
          "notify_update_method", a, alt, 0.3, 2880,
          "Issuer declined and no alternate method on file; notify customer rather than hammering the same card."
        );
      if (alt)
        return pick(
          "retry_alternate", a, alt, a === 2 ? 0.35 : 0.3, 45,
          `Prior attempts failed; final options include alternate method (${alt}).`
        );
      return pick(
        "retry_immediate", a, alt, a === 2 ? 0.3 : 0.18, 60,
        `Soft decline may clear on resubmission; controlled retry ${a} of ${MAX_ATTEMPTS}.`
      );
    }

    case "fraud_flag_false_positive": {
      if (a === 1)
        return pick(
          "escalate_review", a, alt, 0.65, 720,
          "Risk engine auto-blocked a likely false positive; never blind-retry a flagged txn - escalate for manual clearance first."
        );
      return pick(
        "retry_immediate", a, alt, a === 2 ? 0.45 : 0.28, 240,
        `Assuming manual review cleared the flag; safe to retry now (attempt ${a} of ${MAX_ATTEMPTS}).`
      );
    }

    default:
      return null;
  }
}

module.exports = { selectStrategy, MAX_ATTEMPTS, STRATEGIES };
