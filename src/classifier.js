const FAILURE_REASONS = [
  "insufficient_funds",
  "bank_timeout",
  "network_error",
  "card_expired",
  "wrong_cvv",
  "bank_declined",
  "fraud_flag_false_positive",
];

function classifyFailure({ gatewayCode, paymentMethod }) {
  const code = String(gatewayCode || "").toUpperCase();
  const signals = [];

  if (/RISK|AUTO_BLOCK|FP_/.test(code)) {
    signals.push(`risk-engine token in code "${code}"`);
    signals.push("auto-block without human review => likely false positive");
    return {
      failureReason: "fraud_flag_false_positive",
      confidence: 0.93,
      signals,
    };
  }

  if (/EXPIRED/.test(code)) {
    signals.push(`issuer returned card-expired code "${code}"`);
    return { failureReason: "card_expired", confidence: 0.98, signals };
  }

  if (/CVV/.test(code)) {
    signals.push(`explicit CVV mismatch code "${code}"`);
    return { failureReason: "wrong_cvv", confidence: 0.97, signals };
  }

  if (/INSUFFICIENT|LOW_BALANCE|BALANCE/.test(code)) {
    signals.push(`balance-related code "${code}" from issuer`);
    return { failureReason: "insufficient_funds", confidence: 0.95, signals };
  }

  if (/ECONNRESET|NETWORK|ROUTE|SOCKET|SESSION_DROPPED/.test(code)) {
    signals.push(`transport-layer token in code "${code}"`);
    return { failureReason: "network_error", confidence: 0.9, signals };
  }

  if (/TIMEOUT|NO_RESPONSE|UNREACHABLE/.test(code)) {
    const bankish = /BANK|ISSUER|PORTAL|NB-/.test(code);
    if (bankish) {
      signals.push(`timeout waiting on issuer/bank ack ("${code}")`);
      signals.push(`payment_method=${paymentMethod} consistent with slow bank rails`);
      return { failureReason: "bank_timeout", confidence: 0.88, signals };
    }
    signals.push(`generic timeout on PSP hop ("${code}")`);
    signals.push(`payment_method=${paymentMethod} suggests transient network drop`);
    return { failureReason: "network_error", confidence: 0.72, signals };
  }

  if (/DECLINED|DO_NOT_HONOR|REFUSED/.test(code)) {
    signals.push(`blanket issuer decline ("${code}") with no sub-code`);
    return { failureReason: "bank_declined", confidence: 0.85, signals };
  }

  signals.push(`unrecognized code "${code}"`);
  signals.push("falling back to conservative issuer-decline interpretation");
  return { failureReason: "bank_declined", confidence: 0.4, signals };
}

module.exports = { classifyFailure, FAILURE_REASONS };
