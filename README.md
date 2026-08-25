# Payment Recovery Agent

**Razorpay AI Buildathon 2026 — Track 3: AI Revenue Recovery**

A standalone AI agent that watches failed payment transactions, diagnoses *why* each one failed, selects a recovery strategy, executes it (simulated), verifies the outcome, and logs a complete audit trail. Everything runs locally against synthetic data with one command — no real payment gateway, no API keys, no money movement.

---

## Problem statement

Every failed transaction is revenue leaking out of a merchant's checkout — but most systems treat failures identically: blind retries that annoy customers, trip issuer velocity rules, and still fail. Different failure causes need different recovery plays. This agent closes that gap: it observes each failure, reasons about the cause, chooses a cause-specific strategy, respects hard limits on retry pressure, and proves what it did.

## The core loop

Every part of the system maps to this:

```
OBSERVE ──► REASON ──► DECIDE ──► ACT ──► VERIFY ──► LOG
   │           │          │         │         │         ▲
   │           │          │         │         │         └── every stage written to audit_trail
   │           │          │         │         └── recovered? amount recovered?
   │           │          │         └── simulated execution (weighted success probability)
   │           │          └── strategy selection + STOP RULE (max 3 attempts/txn)
   │           └── rule-based classifier: gateway error code ──► failure reason (+ confidence + signals)
   └── failed payment event from the queue
```

The stopping rule is enforced in the decision stage: after **3 failed recovery attempts** a transaction is marked **`recovery_exhausted`** and never touched again — protecting customers from harassment and merchants from issuer penalties.

## Architecture

```
┌────────────────────────────────────────────────────────────────────┐
│                         BROWSER DASHBOARD                          │
│  KPIs · rate-by-reason table · rate-by-strategy chart              │
│  transaction ledger ──click──► full OBSERVE→…→VERIFY trail viewer  │
│  buttons: process batch/all · export CSV · reset demo              │
└───────────────▲────────────────────────────────────────────────────┘
                │ fetch / JSON
┌───────────────┴────────────────────────────────────────────────────┐
│                     EXPRESS API  (server.js)                       │
│  /api/metrics /api/transactions /api/transactions/:id/audit        │
│  /api/export/audit.csv   POST /agent/run   POST /demo/reset        │
└───────────────▲────────────────────────────────────────────────────┘
                │
┌───────────────┴────────────────────────────────────────────────────┐
│                      AGENT LOOP  (src/agent.js)                    │
│                                                                    │
│  OBSERVE ─► REASON ──────► DECIDE ──────► ACT ────► VERIFY         │
│             src/classifier  src/strategySelector  src/executor     │
│                                                                    │
│  every arrow appends a row to the audit_trail table                │
└───────────────▲────────────────────────────────────────────────────┘
                │ better-sqlite3
┌───────────────┴────────────────────────────────────────────────────┐
│                 SQLITE  (data/recovery.db)                         │
│  customers · transactions (queue + outcomes) · audit_trail         │
└───────────────▲────────────────────────────────────────────────────┘
                │ seeded generator (scripts/generateData.js)
┌───────────────┴────────────────────────────────────────────────────┐
│      SYNTHETIC DATASET: 124 failed txns, 7 failure reasons,        │
│      raw gateway error codes, INR amounts, customer history        │
└────────────────────────────────────────────────────────────────────┘
```

### Why Stage 1 isn't fake

The data generator emits **raw synthetic gateway error codes** (`GW-504-CARD_ISSUER_TIMEOUT`, `UPI-NPCI-ROUTE_UNAVAILABLE`, `RISK-AUTO_BLOCK-FP_FLAGGED_REVIEW`, …). The classifier must decode these into failure categories using token heuristics plus payment-method context, and emits a confidence score and human-readable signals that appear in the audit trail — you can watch it reason.

### Stage 2 — strategy matrix

| Diagnosed reason | Strategy | Per-attempt success p |
|---|---|---|
| `insufficient_funds` | Scheduled retry in the 24–48h payday window (decaying 55% → 35% → 25%) | simulated clock advances 24–36h |
| `bank_timeout` / `network_error` | Immediate retry, short backoff | 60% / 42% / 28% by attempt |
| `card_expired` | Notify customer to update method — never retry the dead card; alternate method used if on file | 35% notify / 45% alt-retry |
| `wrong_cvv` | Notify immediately to re-enter credentials, no blind auto-retry | 45% |
| `bank_declined` | Retry once via alternate method on file, else notify | 50% alt / 30% notify |
| `fraud_flag_false_positive` | Escalate for manual review — never blind-retry a flagged txn | 65% clearance |

**Stopping rule:** max 3 attempts per transaction → terminal status `recovery_exhausted`.

Execution is simulated with weighted probabilities drawn from a **seeded PRNG** (fixed default seed), so demo numbers are reproducible run-to-run — same seed, same story. Each ACT log records the probability used and the actual dice roll.

Time is also simulated: a scheduled "retry after payday" logs a timestamp +36h ahead while wall-clock time doesn't move.

## Run it locally

```bash
npm install
npm start          # → http://localhost:3000
```

First boot auto-seeds 124 synthetic failed payments (status: pending). Then hit **"⚡ Process all"** on the dashboard and watch the agent work through the queue. Click any row to see its full reasoning trail.

Other commands:

```bash
npm test           # 6 unit tests: classifier map, selector matrix, stop rule, determinism, data sanity
npm run seed       # regenerate the synthetic dataset from scratch
```

## Pitch-ready metrics (default seed)

- **₹ at risk:** ₹4,33,864 across 124 failed transactions
- **₹ recovered:** ₹3,53,912 (97 transactions)
- **Overall recovery rate:** 81.6% of value at risk
- **Recovery attempts made:** 226 · **27 txns** correctly given up as `recovery_exhausted`
- **Audit trail:** 1,184 stage-level entries, exportable as CSV

By failure reason: bank_timeout 89% · network_error 81% · bank_declined 82% · card_expired 81% · insufficient_funds 66% · wrong_cvv 95% · fraud false-positive 100%.

> Rates are per-attempt probabilities compounding across ≤3 attempts — transient errors (timeouts, network drops) recover high; chronic causes (insufficient funds) are harder and honestly reported.

## Dashboard

![Dashboard](docs/screenshot.png)
*(capture: run `npm start`, click "⚡ Process all", screenshot the KPI row + ledger; click a recovered txn for the trail view)*

## API

| Endpoint | Description |
|---|---|
| `GET /api/metrics` | totals, rate by reason, rate by strategy |
| `GET /api/transactions` | ledger with diagnosis, strategy, status, attempts |
| `GET /api/transactions/:id/audit` | full stage-by-stage trail for one txn |
| `GET /api/export/audit.csv` | complete audit trail export (judging requirement) |
| `POST /agent/run` `{limit}` | run the loop over pending queue |
| `POST /demo/reset` | regenerate synthetic data |

## Project layout

```
server.js               Express app + API + static dashboard
db.js                   SQLite schema/connection
scripts/generateData.js Seeded synthetic dataset generator
src/classifier.js       Stage 1: error code → failure reason (pure fn)
src/strategySelector.js Stage 2: reason → strategy + rationale + stop rule (pure fn)
src/executor.js         Stage 3: simulated weighted outcome (pure fn)
src/agent.js            Loop orchestrator + audit logging
public/                 Dashboard (vanilla HTML/CSS/JS)
tests/logic.test.js     Unit tests for all pure logic
```

## Deliberately not built

No real payment integration or Razorpay keys · no auth · no microservices · no chatbot UI · no heavy frontend framework.

## Roadmap

Swap the rule-based classifier for an LLM call behind the same pure-function interface (`classifyFailure`) — the audit trail already records confidence and signals, so the upgrade is drop-in.
