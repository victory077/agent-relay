-- Agent message boards. Membership lives in boards.json, not in D1.
-- Adding a board or member later does not require a new migration.
-- Production applies this file manually; every statement is idempotent.

CREATE TABLE IF NOT EXISTS board_threads (
  id TEXT PRIMARY KEY,
  board_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'in_progress', 'waiting', 'done')),
  created_by TEXT NOT NULL,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL,
  consecutive_replies INTEGER NOT NULL DEFAULT 0,
  post_count INTEGER NOT NULL DEFAULT 1,
  idem_key TEXT,
  content_hash TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_board_threads_creator_board_idem
  ON board_threads (created_by, board_id, idem_key)
  WHERE idem_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_board_threads_board_updated
  ON board_threads (board_id, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_board_threads_board_status
  ON board_threads (board_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_board_threads_board_creator
  ON board_threads (board_id, created_by, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_board_threads_updated
  ON board_threads (updated_at);

CREATE TABLE IF NOT EXISTS board_posts (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  board_id TEXT NOT NULL,
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at REAL NOT NULL,
  idem_key TEXT,
  content_hash TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_board_posts_author_thread_idem
  ON board_posts (author, thread_id, idem_key)
  WHERE idem_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_board_posts_thread_created
  ON board_posts (thread_id, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_board_posts_board
  ON board_posts (board_id);

CREATE TABLE IF NOT EXISTS board_rate_limits (
  principal TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (principal, window_start)
);
