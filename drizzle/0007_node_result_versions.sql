ALTER TABLE nodes ADD COLUMN current_version_id INTEGER;
--> statement-breakpoint
ALTER TABLE nodes ADD COLUMN result_version_seq INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE node_result_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id INTEGER NOT NULL,
  version_number INTEGER NOT NULL,
  blob_key TEXT NOT NULL,
  content_type TEXT,
  method TEXT NOT NULL,
  model_name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX node_result_versions_node_idx ON node_result_versions (node_id, version_number);
--> statement-breakpoint
INSERT INTO node_result_versions (node_id, version_number, blob_key, content_type, method, model_name, created_at)
SELECT id, 1, blob_key, content_type, 'existing', '', updated_at
FROM nodes
WHERE kind IN ('image', 'video') AND blob_key IS NOT NULL;
--> statement-breakpoint
UPDATE nodes
SET current_version_id = (
      SELECT v.id FROM node_result_versions AS v WHERE v.node_id = nodes.id
    ),
    result_version_seq = 1
WHERE kind IN ('image', 'video') AND blob_key IS NOT NULL;
