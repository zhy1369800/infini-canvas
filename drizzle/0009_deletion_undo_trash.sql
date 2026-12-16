ALTER TABLE nodes ADD COLUMN deleted_at INTEGER;
--> statement-breakpoint
ALTER TABLE nodes ADD COLUMN deletion_record_id INTEGER;
--> statement-breakpoint
ALTER TABLE edges ADD COLUMN deleted_at INTEGER;
--> statement-breakpoint
ALTER TABLE edges ADD COLUMN deletion_record_id INTEGER;
--> statement-breakpoint
ALTER TABLE node_result_versions ADD COLUMN deleted_at INTEGER;
--> statement-breakpoint
ALTER TABLE node_result_versions ADD COLUMN deletion_record_id INTEGER;
--> statement-breakpoint
ALTER TABLE reference_groups ADD COLUMN deleted_at INTEGER;
--> statement-breakpoint
ALTER TABLE reference_groups ADD COLUMN deletion_record_id INTEGER;
--> statement-breakpoint
ALTER TABLE reference_group_members ADD COLUMN deleted_at INTEGER;
--> statement-breakpoint
ALTER TABLE reference_group_members ADD COLUMN deletion_record_id INTEGER;
--> statement-breakpoint
ALTER TABLE image_model_presets ADD COLUMN deleted_at INTEGER;
--> statement-breakpoint
ALTER TABLE image_model_presets ADD COLUMN deletion_record_id INTEGER;
--> statement-breakpoint
CREATE TABLE deletion_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  canvas_id INTEGER,
  entity_id INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  restored_at INTEGER,
  purged_at INTEGER
);
--> statement-breakpoint
CREATE INDEX deletion_records_active_idx ON deletion_records (restored_at, purged_at, id);
--> statement-breakpoint
CREATE INDEX nodes_deleted_idx ON nodes (canvas_id, deleted_at);
--> statement-breakpoint
CREATE INDEX edges_deleted_idx ON edges (deleted_at, from_id, to_id);
