function rollOutcome(probability, rng) {
  const roll = rng();
  return { recovered: roll < probability, roll };
}

function buildNarrative(strategy, recovered) {
  const t = strategy.actionType;
  if (t === "retry") {
    return recovered
      ? `Retry via ${strategy.alternateMethodUsed || "same method"} succeeded at simulated +${strategy.delayMinutes}min.`
      : `Retry via ${strategy.alternateMethodUsed || "same method"} failed again at simulated +${strategy.delayMinutes}min.`;
  }
  if (t === "notify") {
    return recovered
      ? "Customer responded to notification and completed the payment / updated details successfully."
      : "Customer did not respond within the simulated window; no recovery.";
  }
  return recovered
    ? "Manual review cleared the false-positive flag and the charge went through."
    : "Manual review upheld or did not resolve in the simulated window.";
}

function executeStrategy(strategy, rng) {
  const { recovered, roll } = rollOutcome(strategy.successProbability, rng);
  return {
    recovered,
    roll,
    probability: strategy.successProbability,
    narrative: buildNarrative(strategy, recovered),
  };
}

module.exports = { executeStrategy };
