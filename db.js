const Database = require("better-sqlite3");
const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "data");
const DB_PATH = path.join(DATA_DIR, "recovery.db");

function ensureSchema(db) {
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      customer_id TEXT PRIMARY KEY,
      repeat_customer INTEGER NOT NULL DEFAULT 0,
      past_failed_attempts INTEGER NOT NULL DEFAULT 0,
      alternate_method TEXT
    );

    CREATE TABLE IF NOT EXISTS transactions (
      transaction_id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'INR',
      ts TEXT NOT NULL,
      gateway_code TEXT NOT NULL,
      payment_method TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      final_failure_reason TEXT,
      strategy_final TEXT,
      attempts_used INTEGER NOT NULL DEFAULT 0,
      recovered_amount REAL NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS audit_trail (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transaction_id TEXT NOT NULL,
      stage TEXT NOT NULL,
      attempt_number INTEGER,
      real_ts TEXT NOT NULL,
      simulated_ts TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_audit_txn ON audit_trail(transaction_id);
    CREATE INDEX IF NOT EXISTS idx_txn_status ON transactions(status);
  `);
}

function getDb() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new Database(DB_PATH);
  ensureSchema(db);
  return db;
}

module.exports = { getDb, ensureSchema, DB_PATH };
