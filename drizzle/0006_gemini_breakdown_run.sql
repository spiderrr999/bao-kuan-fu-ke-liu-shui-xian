ALTER TABLE projects ADD COLUMN gemini_run_status TEXT NOT NULL DEFAULT 'idle';
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN gemini_run_note TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN gemini_run_at INTEGER;
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN gemini_conversation_url TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN gemini_prompt_text TEXT NOT NULL DEFAULT '';
