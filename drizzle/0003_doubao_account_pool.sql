CREATE TABLE doubao_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nickname TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  daily_total INTEGER NOT NULL DEFAULT 4,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE quota_ledger ADD COLUMN account_id INTEGER;
