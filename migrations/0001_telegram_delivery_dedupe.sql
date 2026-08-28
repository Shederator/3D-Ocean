-- Durable Telegram idempotency ledger.
-- Apply to the D1 database used by the Worker before enabling bot delivery.
CREATE TABLE IF NOT EXISTS telegram_updates (
  update_id INTEGER PRIMARY KEY,
  claimed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS telegram_subscribers (
  chat_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS telegram_deliveries (
  dedupe_key TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  claimed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (dedupe_key, chat_id)
);

CREATE INDEX IF NOT EXISTS idx_telegram_deliveries_claimed_at
  ON telegram_deliveries(claimed_at);
