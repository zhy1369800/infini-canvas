ALTER TABLE node_result_versions ADD COLUMN consistency_check TEXT;
--> statement-breakpoint
ALTER TABLE node_result_versions ADD COLUMN consistency_checked_at INTEGER;
