CREATE TABLE generation_queues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  canvas_id INTEGER NOT NULL,
  chain_key TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'missing',
  status TEXT NOT NULL DEFAULT 'running',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
--> statement-breakpoint
CREATE TABLE generation_queue_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  queue_id INTEGER NOT NULL,
  node_id INTEGER NOT NULL,
  position INTEGER NOT NULL DEFAULT 1,
  title_snapshot TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  reason TEXT NOT NULL DEFAULT '',
  version_number INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
--> statement-breakpoint
CREATE INDEX generation_queues_canvas_idx ON generation_queues (canvas_id, id);
--> statement-breakpoint
CREATE INDEX generation_queue_items_queue_idx ON generation_queue_items (queue_id, position);
--> statement-breakpoint
CREATE INDEX generation_queue_items_node_idx ON generation_queue_items (node_id, status);
