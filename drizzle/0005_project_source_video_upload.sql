ALTER TABLE projects ADD COLUMN source_video_blob_key TEXT;
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN source_video_file_name TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN source_video_mime_type TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN source_video_size_bytes INTEGER NOT NULL DEFAULT 0;
