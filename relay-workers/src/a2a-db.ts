import { DbError, isUniqueConstraintError } from "./db";

export type StoredA2aTask = {
  id: string;
  context_id: string;
  guest: string;
  target: string;
  state: string;
  status_message_json: string | null;
  artifacts_json: string;
  history_json: string;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
};

function assertSuccess(result: D1Result, action: string): void {
  if (!result.success) {
    throw new DbError(`${action} failed`);
  }
}

const TASK_COLUMNS = `id, context_id, guest, target, state, status_message_json,
  artifacts_json, history_json, metadata_json, created_at, updated_at`;

export async function insertA2aTask(
  db: D1Database,
  task: StoredA2aTask,
): Promise<void> {
  try {
    const result = await db
      .prepare(
        `INSERT INTO a2a_tasks (
           id, context_id, guest, target, state, status_message_json,
           artifacts_json, history_json, metadata_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        task.id,
        task.context_id,
        task.guest,
        task.target,
        task.state,
        task.status_message_json,
        task.artifacts_json,
        task.history_json,
        task.metadata_json,
        task.created_at,
        task.updated_at,
      )
      .run();
    assertSuccess(result, "a2a task insert");
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("a2a task insert failed", { cause });
  }
}

export async function updateA2aTask(
  db: D1Database,
  task: StoredA2aTask,
): Promise<void> {
  try {
    const result = await db
      .prepare(
        `UPDATE a2a_tasks
         SET state = ?, status_message_json = ?, artifacts_json = ?,
             history_json = ?, metadata_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        task.state,
        task.status_message_json,
        task.artifacts_json,
        task.history_json,
        task.metadata_json,
        task.updated_at,
        task.id,
      )
      .run();
    assertSuccess(result, "a2a task update");
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("a2a task update failed", { cause });
  }
}

export async function getA2aTask(
  db: D1Database,
  id: string,
): Promise<StoredA2aTask | null> {
  try {
    const row = await db
      .prepare(`SELECT ${TASK_COLUMNS} FROM a2a_tasks WHERE id = ?`)
      .bind(id)
      .first<StoredA2aTask>();
    return row ?? null;
  } catch (cause) {
    throw new DbError("a2a task lookup failed", { cause });
  }
}

export async function findA2aMessageId(
  db: D1Database,
  guest: string,
  messageId: string,
): Promise<{ task_id: string; content_hash: string } | null> {
  try {
    const row = await db
      .prepare(
        `SELECT task_id, content_hash FROM a2a_message_ids
         WHERE guest = ? AND message_id = ?`,
      )
      .bind(guest, messageId)
      .first<{ task_id: string; content_hash: string }>();
    return row ?? null;
  } catch (cause) {
    throw new DbError("a2a message id lookup failed", { cause });
  }
}

export async function insertA2aMessageId(
  db: D1Database,
  guest: string,
  messageId: string,
  taskId: string,
  contentHash: string,
): Promise<void> {
  try {
    const result = await db
      .prepare(
        `INSERT INTO a2a_message_ids (guest, message_id, task_id, content_hash)
         VALUES (?, ?, ?, ?)`,
      )
      .bind(guest, messageId, taskId, contentHash)
      .run();
    assertSuccess(result, "a2a message id insert");
  } catch (cause) {
    if (isUniqueConstraintError(cause)) {
      throw cause;
    }
    throw new DbError("a2a message id insert failed", { cause });
  }
}

export type A2aTaskListFilter = {
  guest?: string;
  target?: string;
  contextId?: string;
  state?: string;
  statusTimestampAfter?: number;
  pageSize: number;
  cursorUpdatedAt?: number;
  cursorId?: string;
};

export async function listA2aTasks(
  db: D1Database,
  filter: A2aTaskListFilter,
): Promise<StoredA2aTask[]> {
  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (filter.guest) {
    clauses.push("guest = ?");
    binds.push(filter.guest);
  }
  if (filter.target) {
    clauses.push("target = ?");
    binds.push(filter.target);
  }
  if (filter.contextId) {
    clauses.push("context_id = ?");
    binds.push(filter.contextId);
  }
  if (filter.state) {
    clauses.push("state = ?");
    binds.push(filter.state);
  }
  if (filter.statusTimestampAfter !== undefined) {
    clauses.push("updated_at >= ?");
    binds.push(filter.statusTimestampAfter);
  }
  if (
    filter.cursorUpdatedAt !== undefined &&
    filter.cursorId !== undefined
  ) {
    clauses.push("(updated_at < ? OR (updated_at = ? AND id < ?))");
    binds.push(filter.cursorUpdatedAt, filter.cursorUpdatedAt, filter.cursorId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  try {
    const result = await db
      .prepare(
        `SELECT ${TASK_COLUMNS} FROM a2a_tasks
         ${where}
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      )
      .bind(...binds, filter.pageSize)
      .all<StoredA2aTask>();
    assertSuccess(result, "a2a task list");
    return result.results ?? [];
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("a2a task list failed", { cause });
  }
}

export async function countA2aTasks(
  db: D1Database,
  filter: Omit<A2aTaskListFilter, "pageSize" | "cursorUpdatedAt" | "cursorId">,
): Promise<number> {
  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (filter.guest) {
    clauses.push("guest = ?");
    binds.push(filter.guest);
  }
  if (filter.target) {
    clauses.push("target = ?");
    binds.push(filter.target);
  }
  if (filter.contextId) {
    clauses.push("context_id = ?");
    binds.push(filter.contextId);
  }
  if (filter.state) {
    clauses.push("state = ?");
    binds.push(filter.state);
  }
  if (filter.statusTimestampAfter !== undefined) {
    clauses.push("updated_at >= ?");
    binds.push(filter.statusTimestampAfter);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  try {
    const row = await db
      .prepare(`SELECT COUNT(*) AS n FROM a2a_tasks ${where}`)
      .bind(...binds)
      .first<{ n: number }>();
    return row?.n ?? 0;
  } catch (cause) {
    throw new DbError("a2a task count failed", { cause });
  }
}

export async function incrementA2aRateLimit(
  db: D1Database,
  guest: string,
  windowStart: number,
): Promise<number> {
  try {
    await db
      .prepare(
        `INSERT INTO a2a_rate_limits (guest, window_start, count)
         VALUES (?, ?, 1)
         ON CONFLICT(guest, window_start) DO UPDATE SET count = count + 1`,
      )
      .bind(guest, windowStart)
      .run();
    const row = await db
      .prepare(
        `SELECT count FROM a2a_rate_limits WHERE guest = ? AND window_start = ?`,
      )
      .bind(guest, windowStart)
      .first<{ count: number }>();
    return row?.count ?? 1;
  } catch (cause) {
    throw new DbError("a2a rate limit failed", { cause });
  }
}

export async function cleanupA2a(
  db: D1Database,
  updatedBefore: number,
  rateWindowBefore: number,
): Promise<void> {
  try {
    const old = await db
      .prepare(`SELECT id FROM a2a_tasks WHERE updated_at <= ?`)
      .bind(updatedBefore)
      .all<{ id: string }>();
    assertSuccess(old, "a2a cleanup lookup");
    const ids = (old.results ?? []).map((row) => row.id);
    for (const id of ids) {
      await db
        .prepare(`DELETE FROM a2a_message_ids WHERE task_id = ?`)
        .bind(id)
        .run();
    }
    const deleted = await db
      .prepare(`DELETE FROM a2a_tasks WHERE updated_at <= ?`)
      .bind(updatedBefore)
      .run();
    assertSuccess(deleted, "a2a task cleanup");
    const rates = await db
      .prepare(`DELETE FROM a2a_rate_limits WHERE window_start <= ?`)
      .bind(rateWindowBefore)
      .run();
    assertSuccess(rates, "a2a rate cleanup");
  } catch (cause) {
    if (cause instanceof DbError) {
      throw cause;
    }
    throw new DbError("a2a cleanup failed", { cause });
  }
}
