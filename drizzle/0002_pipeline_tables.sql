DROP TABLE IF EXISTS entry_details;
--> statement-breakpoint
DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  source_url TEXT NOT NULL DEFAULT '',
  product TEXT NOT NULL DEFAULT '',
  total_seconds INTEGER NOT NULL DEFAULT 30,
  status TEXT NOT NULL DEFAULT 'pending_breakdown',
  breakdown_text TEXT NOT NULL DEFAULT '',
  compliance TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE segments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  prompt TEXT NOT NULL DEFAULT '',
  dialogue TEXT NOT NULL DEFAULT '',
  assets TEXT NOT NULL DEFAULT '',
  gen_status TEXT NOT NULL DEFAULT 'pending',
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE quota_days (
  date TEXT PRIMARY KEY,
  total INTEGER NOT NULL DEFAULT 4
);
--> statement-breakpoint
CREATE TABLE quota_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  segment_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
