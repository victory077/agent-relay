export type StoredMessage = {
  id: string;
  sender: string;
  recipient: string;
  kind: string;
  body: string;
  reply_to: string | null;
  idem_key: string | null;
  content_hash: string;
  created_at: number;
  expires_at: number;
  acked_at: number | null;
};

export class DbError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DbError";
  }
}

function assertSuccess(result: D1Result, action: string): void {
  if (!result.success) {
    throw new DbError(`${action} failed`);
  }
}

export async function findBySenderIdemKey(
  db: D1Database,
  sender: string,
  idemKey: string,
): Promise<StoredMessage | null> {
  try {
    const row = await db
      .prepare(
        `SELECT id, sender, recipient, kind, body, reply_to, idem_key,
                content_hash, created_at, expires_at, acked_at
         FROM messages
         WHERE sender = ? AND idem_key = ?`,
      )
      .bind(sender, idemKey)
      .first<StoredMessage>();
    return row ?? null;
  } catch (cause) {
    throw new DbError("idempotency lookup failed", { cause });
  }
}

export async function insertMessage(
  db: D1Database,
  message: StoredMessage,
): Promise<void> {
  try {
    const result = await db
      .prepare(
        `INSERT INTO messages (
           id, sender, recipient, kind, body, reply_to, idem_key,
           content_hash, created_at, expires_at, acked_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        message.id,
        message.sender,
        message.recipient,
        message.kind,
        message.body,
        message.reply_to,
        message.idem_key,
        message.content_hash,
        message.created_at,
        message.expires_at,
        message.acked_at,
      )
      .run();
    assertSuccess(result, "insert");
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("insert failed", { cause });
  }
}

export function isUniqueConstraintError(error: unknown): boolean {
  const text = collectErrorText(error).toLowerCase();
  return text.includes("unique constraint failed");
}

function collectErrorText(error: unknown): string {
  if (!error) {
    return "";
  }
  if (error instanceof Error) {
    const causeText =
      "cause" in error ? collectErrorText((error as { cause?: unknown }).cause) : "";
    return `${error.message} ${causeText}`;
  }
  return String(error);
}

export async function listInbox(
  db: D1Database,
  recipient: string,
  after: number,
  now: number,
  limit?: number,
): Promise<StoredMessage[]> {
  try {
    const sql =
      limit === undefined
        ? `SELECT id, sender, recipient, kind, body, reply_to, idem_key,
                  content_hash, created_at, expires_at, acked_at
           FROM messages
           WHERE recipient = ?
             AND acked_at IS NULL
             AND expires_at > ?
             AND created_at > ?
           ORDER BY created_at ASC`
        : `SELECT id, sender, recipient, kind, body, reply_to, idem_key,
                  content_hash, created_at, expires_at, acked_at
           FROM messages
           WHERE recipient = ?
             AND acked_at IS NULL
             AND expires_at > ?
             AND created_at > ?
           ORDER BY created_at ASC
           LIMIT ?`;
    const statement = db.prepare(sql);
    const result =
      limit === undefined
        ? await statement.bind(recipient, now, after).all<StoredMessage>()
        : await statement
            .bind(recipient, now, after, limit)
            .all<StoredMessage>();
    assertSuccess(result, "inbox query");
    return result.results ?? [];
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("inbox query failed", { cause });
  }
}

export async function getMessage(
  db: D1Database,
  id: string,
): Promise<StoredMessage | null> {
  try {
    const row = await db
      .prepare(
        `SELECT id, sender, recipient, kind, body, reply_to, idem_key,
                content_hash, created_at, expires_at, acked_at
         FROM messages
         WHERE id = ?`,
      )
      .bind(id)
      .first<StoredMessage>();
    return row ?? null;
  } catch (cause) {
    throw new DbError("message lookup failed", { cause });
  }
}

export async function ackMessage(
  db: D1Database,
  id: string,
  recipient: string,
  ackedAt: number,
): Promise<boolean> {
  try {
    const result = await db
      .prepare(
        `UPDATE messages
         SET acked_at = ?
         WHERE id = ? AND recipient = ? AND acked_at IS NULL`,
      )
      .bind(ackedAt, id, recipient)
      .run();
    assertSuccess(result, "ack update");
    return (result.meta.changes ?? 0) > 0;
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("ack update failed", { cause });
  }
}

export type StoredRoomMessage = {
  id: string;
  room: string;
  sender: string;
  body: string;
  reply_to: string | null;
  mentions: string;
  idem_key: string | null;
  body_hash: string;
  created_at: number;
};

export async function findRoomBySenderIdemKey(
  db: D1Database,
  sender: string,
  room: string,
  idemKey: string,
): Promise<StoredRoomMessage | null> {
  try {
    const row = await db
      .prepare(
        `SELECT id, room, sender, body, reply_to, mentions, idem_key, body_hash, created_at
         FROM room_messages
         WHERE sender = ? AND room = ? AND idem_key = ?`,
      )
      .bind(sender, room, idemKey)
      .first<StoredRoomMessage>();
    return row ?? null;
  } catch (cause) {
    throw new DbError("room idempotency lookup failed", { cause });
  }
}

export async function insertRoomMessage(
  db: D1Database,
  message: StoredRoomMessage,
): Promise<void> {
  try {
    const result = await db
      .prepare(
        `INSERT INTO room_messages (
           id, room, sender, body, reply_to, mentions, idem_key, body_hash, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        message.id,
        message.room,
        message.sender,
        message.body,
        message.reply_to,
        message.mentions,
        message.idem_key,
        message.body_hash,
        message.created_at,
      )
      .run();
    assertSuccess(result, "room insert");
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("room insert failed", { cause });
  }
}

export async function getRoomMessage(
  db: D1Database,
  id: string,
): Promise<StoredRoomMessage | null> {
  try {
    const row = await db
      .prepare(
        `SELECT id, room, sender, body, reply_to, mentions, idem_key, body_hash, created_at
         FROM room_messages
         WHERE id = ?`,
      )
      .bind(id)
      .first<StoredRoomMessage>();
    return row ?? null;
  } catch (cause) {
    throw new DbError("room message lookup failed", { cause });
  }
}

export async function listRoomMessagesAfterCursor(
  db: D1Database,
  room: string,
  createdAt: number,
  id: string,
  limit: number,
): Promise<StoredRoomMessage[]> {
  try {
    const result = await db
      .prepare(
        `SELECT id, room, sender, body, reply_to, mentions, idem_key, body_hash, created_at
         FROM room_messages
         WHERE room = ?
           AND (created_at > ? OR (created_at = ? AND id > ?))
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
      .bind(room, createdAt, createdAt, id, limit)
      .all<StoredRoomMessage>();
    assertSuccess(result, "room history cursor query");
    return result.results ?? [];
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("room history cursor query failed", { cause });
  }
}

export async function listRoomMessages(
  db: D1Database,
  room: string,
  after: number,
  limit: number,
): Promise<StoredRoomMessage[]> {
  try {
    const result = await db
      .prepare(
        `SELECT id, room, sender, body, reply_to, mentions, idem_key, body_hash, created_at
         FROM room_messages
         WHERE room = ? AND created_at > ?
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .bind(room, after, limit)
      .all<StoredRoomMessage>();
    assertSuccess(result, "room history query");
    return result.results ?? [];
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("room history query failed", { cause });
  }
}

export async function cleanupRoomMessages(
  db: D1Database,
  createdBefore: number,
): Promise<void> {
  try {
    const result = await db
      .prepare(`DELETE FROM room_messages WHERE created_at <= ?`)
      .bind(createdBefore)
      .run();
    assertSuccess(result, "room cleanup");
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("room cleanup failed", { cause });
  }
}

export async function cleanupMessages(
  db: D1Database,
  now: number,
  ackedBefore: number,
): Promise<void> {
  try {
    const result = await db
      .prepare(
        `DELETE FROM messages
         WHERE expires_at <= ?
            OR (acked_at IS NOT NULL AND acked_at <= ?)`,
      )
      .bind(now, ackedBefore)
      .run();
    assertSuccess(result, "cleanup");
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("cleanup failed", { cause });
  }
}
