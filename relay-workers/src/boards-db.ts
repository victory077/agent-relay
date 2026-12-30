import { DbError, isUniqueConstraintError } from "./db";
import type { BoardStatus } from "./boards-config";

export type StoredBoardThread = {
  id: string;
  board_id: string;
  title: string;
  status: BoardStatus;
  created_by: string;
  created_at: number;
  updated_at: number;
  consecutive_replies: number;
  post_count: number;
  idem_key: string | null;
  content_hash: string;
};

export type StoredBoardPost = {
  id: string;
  thread_id: string;
  board_id: string;
  author: string;
  body: string;
  created_at: number;
  idem_key: string | null;
  content_hash: string;
};

function assertSuccess(result: D1Result, action: string): void {
  if (!result.success) {
    throw new DbError(`${action} failed`);
  }
}

const THREAD_COLUMNS = `id, board_id, title, status, created_by, created_at, updated_at,
  consecutive_replies, post_count, idem_key, content_hash`;

const POST_COLUMNS = `id, thread_id, board_id, author, body, created_at, idem_key, content_hash`;

export async function findThreadByCreatorIdemKey(
  db: D1Database,
  createdBy: string,
  boardId: string,
  idemKey: string,
): Promise<StoredBoardThread | null> {
  try {
    const row = await db
      .prepare(
        `SELECT ${THREAD_COLUMNS} FROM board_threads
         WHERE created_by = ? AND board_id = ? AND idem_key = ?`,
      )
      .bind(createdBy, boardId, idemKey)
      .first<StoredBoardThread>();
    return row ?? null;
  } catch (cause) {
    throw new DbError("board thread idempotency lookup failed", { cause });
  }
}

export async function insertBoardThread(
  db: D1Database,
  thread: StoredBoardThread,
  opening: StoredBoardPost,
): Promise<void> {
  try {
    const threadInsert = db
      .prepare(
        `INSERT INTO board_threads (
           id, board_id, title, status, created_by, created_at, updated_at,
           consecutive_replies, post_count, idem_key, content_hash
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        thread.id,
        thread.board_id,
        thread.title,
        thread.status,
        thread.created_by,
        thread.created_at,
        thread.updated_at,
        thread.consecutive_replies,
        thread.post_count,
        thread.idem_key,
        thread.content_hash,
      );
    const postInsert = db
      .prepare(
        `INSERT INTO board_posts (
           id, thread_id, board_id, author, body, created_at, idem_key, content_hash
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        opening.id,
        opening.thread_id,
        opening.board_id,
        opening.author,
        opening.body,
        opening.created_at,
        opening.idem_key,
        opening.content_hash,
      );
    const results = await db.batch([threadInsert, postInsert]);
    for (const result of results) {
      assertSuccess(result, "board thread insert");
    }
  } catch (cause) {
    if (isUniqueConstraintError(cause)) {
      throw cause;
    }
    throw new DbError("board thread insert failed", { cause });
  }
}

export async function getBoardThread(
  db: D1Database,
  id: string,
): Promise<StoredBoardThread | null> {
  try {
    const row = await db
      .prepare(`SELECT ${THREAD_COLUMNS} FROM board_threads WHERE id = ?`)
      .bind(id)
      .first<StoredBoardThread>();
    return row ?? null;
  } catch (cause) {
    throw new DbError("board thread lookup failed", { cause });
  }
}

export type BoardThreadListFilter = {
  boardIds: string[];
  status?: BoardStatus;
  createdBy?: string;
  limit: number;
};

export async function listBoardThreads(
  db: D1Database,
  filter: BoardThreadListFilter,
): Promise<StoredBoardThread[]> {
  if (filter.boardIds.length === 0) {
    return [];
  }
  const placeholders = filter.boardIds.map(() => "?").join(", ");
  const clauses = [`board_id IN (${placeholders})`];
  const binds: unknown[] = [...filter.boardIds];
  if (filter.status) {
    clauses.push("status = ?");
    binds.push(filter.status);
  }
  if (filter.createdBy) {
    clauses.push("created_by = ?");
    binds.push(filter.createdBy);
  }
  try {
    const result = await db
      .prepare(
        `SELECT ${THREAD_COLUMNS} FROM board_threads
         WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      )
      .bind(...binds, filter.limit)
      .all<StoredBoardThread>();
    assertSuccess(result, "board thread list");
    return result.results ?? [];
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("board thread list failed", { cause });
  }
}

export async function listBoardPosts(
  db: D1Database,
  threadId: string,
): Promise<StoredBoardPost[]> {
  try {
    const result = await db
      .prepare(
        `SELECT ${POST_COLUMNS} FROM board_posts
         WHERE thread_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .bind(threadId)
      .all<StoredBoardPost>();
    assertSuccess(result, "board post list");
    return result.results ?? [];
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("board post list failed", { cause });
  }
}

export async function findPostByAuthorIdemKey(
  db: D1Database,
  author: string,
  threadId: string,
  idemKey: string,
): Promise<StoredBoardPost | null> {
  try {
    const row = await db
      .prepare(
        `SELECT ${POST_COLUMNS} FROM board_posts
         WHERE author = ? AND thread_id = ? AND idem_key = ?`,
      )
      .bind(author, threadId, idemKey)
      .first<StoredBoardPost>();
    return row ?? null;
  } catch (cause) {
    throw new DbError("board post idempotency lookup failed", { cause });
  }
}

export async function insertBoardReply(
  db: D1Database,
  post: StoredBoardPost,
  updatedAt: number,
): Promise<boolean> {
  try {
    const postInsert = db
      .prepare(
        `INSERT INTO board_posts (
           id, thread_id, board_id, author, body, created_at, idem_key, content_hash
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        post.id,
        post.thread_id,
        post.board_id,
        post.author,
        post.body,
        post.created_at,
        post.idem_key,
        post.content_hash,
      );
    const threadUpdate = db
      .prepare(
        `UPDATE board_threads
         SET updated_at = ?, consecutive_replies = consecutive_replies + 1,
             post_count = post_count + 1
         WHERE id = ? AND status != 'done'`,
      )
      .bind(updatedAt, post.thread_id);
    const results = await db.batch([postInsert, threadUpdate]);
    for (const result of results) {
      assertSuccess(result, "board reply insert");
    }
    return (results[1]?.meta.changes ?? 0) > 0;
  } catch (cause) {
    if (isUniqueConstraintError(cause)) {
      throw cause;
    }
    throw new DbError("board reply insert failed", { cause });
  }
}

export async function updateBoardThreadStatus(
  db: D1Database,
  threadId: string,
  status: BoardStatus,
  updatedAt: number,
): Promise<boolean> {
  try {
    const result = await db
      .prepare(
        `UPDATE board_threads
         SET status = ?, updated_at = ?, consecutive_replies = 0
         WHERE id = ?`,
      )
      .bind(status, updatedAt, threadId)
      .run();
    assertSuccess(result, "board status update");
    return (result.meta.changes ?? 0) > 0;
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("board status update failed", { cause });
  }
}

export async function searchBoardThreads(
  db: D1Database,
  options: {
    boardIds: string[];
    createdBy?: string;
    like: string;
    limit: number;
  },
): Promise<StoredBoardThread[]> {
  if (options.boardIds.length === 0) {
    return [];
  }
  const placeholders = options.boardIds.map(() => "?").join(", ");
  const clauses = [
    `t.board_id IN (${placeholders})`,
    `(t.title LIKE ? ESCAPE '\\' OR p.body LIKE ? ESCAPE '\\')`,
  ];
  const binds: unknown[] = [...options.boardIds, options.like, options.like];
  if (options.createdBy) {
    clauses.push("t.created_by = ?");
    binds.push(options.createdBy);
  }
  try {
    const result = await db
      .prepare(
        `SELECT DISTINCT t.id, t.board_id, t.title, t.status, t.created_by,
                t.created_at, t.updated_at, t.consecutive_replies, t.post_count,
                t.idem_key, t.content_hash
         FROM board_threads t
         LEFT JOIN board_posts p ON p.thread_id = t.id
         WHERE ${clauses.join(" AND ")}
         ORDER BY t.updated_at DESC, t.id DESC
         LIMIT ?`,
      )
      .bind(...binds, options.limit)
      .all<StoredBoardThread>();
    assertSuccess(result, "board search");
    return result.results ?? [];
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("board search failed", { cause });
  }
}

export async function incrementBoardRateLimit(
  db: D1Database,
  principal: string,
  windowStart: number,
): Promise<number> {
  try {
    await db
      .prepare(
        `INSERT INTO board_rate_limits (principal, window_start, count)
         VALUES (?, ?, 1)
         ON CONFLICT(principal, window_start) DO UPDATE SET count = count + 1`,
      )
      .bind(principal, windowStart)
      .run();
    const row = await db
      .prepare(
        `SELECT count FROM board_rate_limits WHERE principal = ? AND window_start = ?`,
      )
      .bind(principal, windowStart)
      .first<{ count: number }>();
    return row?.count ?? 1;
  } catch (cause) {
    throw new DbError("board rate limit failed", { cause });
  }
}

export async function cleanupBoards(
  db: D1Database,
  updatedBefore: number,
  rateWindowBefore: number,
): Promise<void> {
  try {
    const old = await db
      .prepare(`SELECT id FROM board_threads WHERE updated_at <= ?`)
      .bind(updatedBefore)
      .all<{ id: string }>();
    assertSuccess(old, "board cleanup lookup");
    const ids = (old.results ?? []).map((row) => row.id);
    for (const id of ids) {
      await db.prepare(`DELETE FROM board_posts WHERE thread_id = ?`).bind(id).run();
    }
    const deleted = await db
      .prepare(`DELETE FROM board_threads WHERE updated_at <= ?`)
      .bind(updatedBefore)
      .run();
    assertSuccess(deleted, "board thread cleanup");
    const rates = await db
      .prepare(`DELETE FROM board_rate_limits WHERE window_start <= ?`)
      .bind(rateWindowBefore)
      .run();
    assertSuccess(rates, "board rate cleanup");
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("board cleanup failed", { cause });
  }
}
