-- Agent relay message queue (D1 / SQLite).
-- Idempotency is scoped per sender: (sender, idem_key).

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('chat', 'task', 'result')),
  body TEXT NOT NULL,
  reply_to TEXT,
  idem_key TEXT,
  content_hash TEXT NOT NULL,
  created_at REAL NOT NULL,
  expires_at REAL NOT NULL,
  acked_at REAL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_sender_idem
  ON messages (sender, idem_key)
  WHERE idem_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_messages_inbox
  ON messages (recipient, acked_at, expires_at, created_at);

CREATE INDEX IF NOT EXISTS idx_messages_expires
  ON messages (expires_at);

CREATE INDEX IF NOT EXISTS idx_messages_acked
  ON messages (acked_at);
