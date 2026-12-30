-- A2A 1.0 tasks for external guest agents.
-- Independent of the 7-day 1:1 inbox TTL. Inbox rows still expire normally.

CREATE TABLE IF NOT EXISTS a2a_tasks (
  id TEXT PRIMARY KEY,
  context_id TEXT NOT NULL,
  guest TEXT NOT NULL,
  target TEXT NOT NULL,
  state TEXT NOT NULL,
  status_message_json TEXT,
  artifacts_json TEXT NOT NULL DEFAULT '[]',
  history_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_a2a_tasks_guest_updated
  ON a2a_tasks (guest, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_a2a_tasks_target_updated
  ON a2a_tasks (target, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_a2a_tasks_context
  ON a2a_tasks (context_id);

CREATE INDEX IF NOT EXISTS idx_a2a_tasks_updated
  ON a2a_tasks (updated_at);

CREATE TABLE IF NOT EXISTS a2a_message_ids (
  guest TEXT NOT NULL,
  message_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  PRIMARY KEY (guest, message_id)
);

CREATE TABLE IF NOT EXISTS a2a_rate_limits (
  guest TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (guest, window_start)
);
