CREATE TABLE canvases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL DEFAULT '我的画布',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO canvases (id, title, created_at, updated_at)
VALUES (1, '我的画布', CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000);
--> statement-breakpoint
ALTER TABLE nodes ADD COLUMN canvas_id INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
CREATE INDEX nodes_canvas_id_idx ON nodes (canvas_id);
