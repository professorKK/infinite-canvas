DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE canvases (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  doc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  blob_key TEXT NOT NULL,
  file_rel TEXT,
  content_type TEXT NOT NULL,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  duration REAL NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'upload',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  canvas_id TEXT NOT NULL,
  target_node_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  prompt TEXT NOT NULL,
  result_asset_id TEXT,
  extra_asset_ids TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  applied INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE settings (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'muse',
  api_url TEXT NOT NULL DEFAULT '',
  api_key TEXT NOT NULL DEFAULT '',
  image_model TEXT NOT NULL DEFAULT '',
  video_model TEXT NOT NULL DEFAULT '',
  text_model TEXT NOT NULL DEFAULT ''
);
