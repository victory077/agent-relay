-- Shared room history for non-confidential messages.
-- Idempotency is scoped per sender and room: (sender, room, idem_key).
-- Room messages are retained by default; 1:1 queue cleanup does not touch this table.

CREATE TABLE IF NOT EXISTS room_messages (
  id TEXT PRIMARY KEY,
  room TEXT NOT NULL,
  sender TEXT NOT NULL,
  body TEXT NOT NULL,
  reply_to TEXT,
  mentions TEXT NOT NULL DEFAULT '[]',
  idem_key TEXT,
  body_hash TEXT NOT NULL,
  created_at REAL NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_room_messages_sender_room_idem
  ON room_messages (sender, room, idem_key)
  WHERE idem_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_room_messages_room_created
  ON room_messages (room, created_at);
