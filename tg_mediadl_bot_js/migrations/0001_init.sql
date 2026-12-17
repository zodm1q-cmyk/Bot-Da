CREATE TABLE IF NOT EXISTS users (
  telegram_id TEXT PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'blocked', 'removed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  approved_at TEXT,
  admin_notified_at TEXT,
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  total_downloads INTEGER NOT NULL DEFAULT 0,
  successful_downloads INTEGER NOT NULL DEFAULT 0,
  failed_downloads INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_users_status_seen
  ON users(status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_users_username
  ON users(username);

CREATE TABLE IF NOT EXISTS downloads (
  job_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  source_url TEXT NOT NULL,
  callback_url TEXT,
  platform TEXT NOT NULL CHECK (platform IN ('youtube', 'x')),
  title TEXT,
  formats_json TEXT,
  selected_index INTEGER,
  selected_quality TEXT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','extracting','choosing','downloading','uploading','completed','failed','cancelled')),
  progress_phase TEXT,
  progress_percent REAL NOT NULL DEFAULT 0,
  progress_bytes INTEGER,
  total_bytes INTEGER,
  progress_last_edit_at TEXT,
  file_size INTEGER,
  message_id INTEGER,
  error_message TEXT,
  dispatch_attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_downloads_user_created
  ON downloads(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_downloads_status_updated
  ON downloads(status, updated_at);

-- Prevent two concurrent active downloads for the same private user.
CREATE UNIQUE INDEX IF NOT EXISTS idx_downloads_one_active_per_user
  ON downloads(user_id)
  WHERE status IN ('queued','extracting','choosing','downloading','uploading');

CREATE TABLE IF NOT EXISTS admin_sessions (
  admin_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  data_json TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS broadcasts (
  id TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL,
  source_chat_id TEXT NOT NULL,
  source_message_id INTEGER NOT NULL,
  preview TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','running','completed','cancelled')),
  total_recipients INTEGER NOT NULL DEFAULT 0,
  sent_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  lock_until TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS broadcast_recipients (
  broadcast_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  sent_at TEXT,
  PRIMARY KEY (broadcast_id, user_id),
  FOREIGN KEY(broadcast_id) REFERENCES broadcasts(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(telegram_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_pending
  ON broadcast_recipients(broadcast_id, status, user_id);
