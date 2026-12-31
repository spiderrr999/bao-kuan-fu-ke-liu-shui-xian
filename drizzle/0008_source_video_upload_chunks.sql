CREATE TABLE source_video_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  upload_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  data_base64 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX source_video_chunks_project_upload_idx ON source_video_chunks (project_id, upload_id, idx);
