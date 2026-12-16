ALTER TABLE edges ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE edges
SET sort_order = (
  SELECT COUNT(*)
  FROM edges AS earlier
  WHERE earlier.to_id = edges.to_id AND earlier.id < edges.id
);
--> statement-breakpoint
CREATE INDEX edges_to_sort_idx ON edges (to_id, sort_order, id);
--> statement-breakpoint
CREATE TABLE reference_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  canvas_id INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX reference_groups_canvas_idx ON reference_groups (canvas_id, id);
--> statement-breakpoint
CREATE TABLE reference_group_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL,
  node_id INTEGER NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  title_snapshot TEXT NOT NULL DEFAULT '',
  role_snapshot TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX reference_group_members_group_idx ON reference_group_members (group_id, sort_order, id);
--> statement-breakpoint
CREATE INDEX reference_group_members_node_idx ON reference_group_members (node_id);
