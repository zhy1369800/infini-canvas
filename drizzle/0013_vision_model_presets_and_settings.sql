ALTER TABLE image_model_presets ADD COLUMN kind TEXT NOT NULL DEFAULT 'image';
--> statement-breakpoint
CREATE TABLE app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
