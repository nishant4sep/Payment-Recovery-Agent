function mulberry32(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const REASON_WEIGHTS = [
  ["insufficient_funds", 27],
  ["bank_timeout", 21],
  ["network_error", 13],
  ["bank_declined", 13],
  ["card_expired", 11],
  ["wrong_cvv", 10],
  ["fraud_flag_false_positive", 5],
];

const METHOD_WEIGHTS = [
  ["upi", 40],
  ["card", 30],
  ["netbanking", 18],
  ["wallet", 12],
];

const GATEWAY_CODES = {
  insufficient_funds: {
    card: "GW-5307-CARD_ISSUER-INSUFFICIENT_FUNDS",
    upi: "UPI-BPR-RESP-INSUFFICIENT_BALANCE",
    netbanking: "NB-ERR-ACCT_LOW_BALANCE",
    wallet: "WLT-PSP-ERR-INSUFFICIENT_WALLET_BALANCE",
  },
  bank_timeout: {
    card: "GW-504-CARD_ISSUER_TIMEOUT",
    upi: "UPI-REM-TIMEOUT_PENDING_AT_BANK",
    netbanking: "NB-TIMEOUT-BANK_PORTAL_NO_RESPONSE",
    wallet: "WLT-PSP-TIMEOUT-ISSUER_UNREACHABLE",
  },
  network_error: {
    card: "GW-NET-ECONNRESET_PSP",
    upi: "UPI-NPCI-ROUTE_UNAVAILABLE",
    netbanking: "NB-NET-SESSION_DROPPED",
    wallet: "WLT-NET-SOCKET_TIMEOUT",
  },
  card_expired: {
    card: "GW-5311-CARD_EXPIRED",
  },
  wrong_cvv: {
    card: "GW-5302-CVV2_MISMATCH",
  },
  bank_declined: {
    card: "GW-5006-DO_NOT_HONOR",
    upi: "UPI-REP-DECLINED_BY_REMITTING_BANK",
    netbanking: "NB-DECL-BANK_REFUSED_TRANSACTION",
    wallet: "WLT-PSP-DECLINED_BY_ISSUER",
  },
  fraud_flag_false_positive: {
    card: "RISK-AUTO_BLOCK-FP_FLAGGED_REVIEW",
    upi: "RISK-AUTO_BLOCK-FP_FLAGGED_REVIEW",
    netbanking: "RISK-AUTO_BLOCK-FP_FLAGGED_REVIEW",
    wallet: "RISK-AUTO_BLOCK-FP_FLAGGED_REVIEW",
  },
};

const AMOUNT_BUCKETS = [
  [0.2, 99, 499],
  [0.35, 500, 1999],
  [0.25, 2000, 4999],
  [0.15, 5000, 14999],
  [0.05, 15000, 29999],
];

function weightedPick(rng, pairs) {
  const total = pairs.reduce((s, [, w]) => s + w, 0);
  let r = rng() * total;
  for (const [value, w] of pairs) {
    r -= w;
    if (r <= 0) return value;
  }
  return pairs[pairs.length - 1][0];
}

function drawAmount(rng) {
  const roll = rng();
  let acc = 0;
  for (const [p, lo, hi] of AMOUNT_BUCKETS) {
    acc += p;
    if (roll <= acc) return Math.round(lo + rng() * (hi - lo));
  }
  return Math.round(500 + rng() * 1500);
}

function randomId(rng, prefix, len = 6) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ123456789";
  let out = "";
  for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * chars.length)];
  return `${prefix}_${out}`;
}

function generateDataset({ count = 124, seed = 20260825 } = {}) {
  const rng = mulberry32(seed);

  const customers = [];
  for (let i = 0; i < 90; i++) {
    const repeat = rng() < 0.55;
    customers.push({
      customer_id: `cust_${String(1000 + i)}`,
      repeat_customer: repeat ? 1 : 0,
      past_failed_attempts: repeat ? Math.floor(rng() * 4) + 1 : Math.floor(rng() * 2),
      alternate_method:
        rng() < 0.62
          ? weightedPick(rng, METHOD_WEIGHTS)
          : null,
    });
  }

  const transactions = [];
  const now = Date.now();
  for (let i = 0; i < count; i++) {
    let reason = weightedPick(rng, REASON_WEIGHTS);
    let method;
    if (reason === "card_expired" || reason === "wrong_cvv") {
      method = "card";
    } else if (reason === "fraud_flag_false_positive") {
      method = weightedPick(rng, METHOD_WEIGHTS);
    } else {
      method = weightedPick(rng, METHOD_WEIGHTS);
    }
    const pool = GATEWAY_CODES[reason];
    const methodsForKey = Object.keys(pool).includes(method)
      ? method
      : Object.keys(pool)[Math.floor(rng() * Object.keys(pool).length)];
    const gatewayCode = pool[methodsForKey];

    const customer = customers[Math.floor(rng() * customers.length)];
    const ts = new Date(now - rng() * 21 * 24 * 3600 * 1000).toISOString();

    transactions.push({
      transaction_id: randomId(rng, "txn"),
      customer_id: customer.customer_id,
      amount: drawAmount(rng),
      currency: "INR",
      ts,
      gateway_code: gatewayCode,
      payment_method: methodsForKey,
    });
  }
  transactions.sort((a, b) => a.ts.localeCompare(b.ts));
  return { customers, transactions };
}

function generateAndLoad(db, options) {
  const { customers, transactions } = generateDataset(options);

  const wipe = db.transaction(() => {
    db.prepare("DELETE FROM audit_trail").run();
    db.prepare("DELETE FROM transactions").run();
    db.prepare("DELETE FROM customers").run();
  });
  wipe();

  const insertCustomer = db.prepare(`
    INSERT INTO customers (customer_id, repeat_customer, past_failed_attempts, alternate_method)
    VALUES (@customer_id, @repeat_customer, @past_failed_attempts, @alternate_method)
  `);
  const insertTxn = db.prepare(`
    INSERT INTO transactions (transaction_id, customer_id, amount, currency, ts, gateway_code, payment_method, status)
    VALUES (@transaction_id, @customer_id, @amount, @currency, @ts, @gateway_code, @payment_method, 'pending')
  `);

  const load = db.transaction(() => {
    for (const c of customers) insertCustomer.run(c);
    for (const t of transactions) insertTxn.run(t);
  });
  load();

  return { customers: customers.length, transactions: transactions.length };
}

module.exports = { generateAndLoad, generateDataset, mulberry32 };

if (require.main === module) {
  const Database = require("better-sqlite3");
  const { ensureSchema, DB_PATH } = require("../db");
  const fs = require("fs");
  const path = require("path");
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new Database(DB_PATH);
  ensureSchema(db);
  const res = generateAndLoad(db, {});
  console.log(`Seeded ${res.customers} customers and ${res.transactions} failed transactions into ${DB_PATH}`);
}
