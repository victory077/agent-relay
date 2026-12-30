import { knownAgents } from "./auth";
import type { BoardCaller } from "./boards-auth";
import {
  boardConfigOrNull,
  boardLimits,
  boardsForMember,
  DEFAULT_BOARD_LIST_LIMIT,
  findBoard,
  isBoardStatus,
  MAX_BOARD_LIST_LIMIT,
  MAX_BOARD_SEARCH_CHARS,
  MAX_BOARD_TITLE_CHARS,
  membershipOf,
  MIN_BOARD_SEARCH_CHARS,
  type BoardDefinition,
  type BoardMember,
  type BoardStatus,
} from "./boards-config";
import {
  cleanupBoards,
  findPostByAuthorIdemKey,
  findThreadByCreatorIdemKey,
  getBoardThread,
  incrementBoardRateLimit,
  insertBoardReply,
  insertBoardThread,
  listBoardPosts,
  listBoardThreads,
  searchBoardThreads,
  updateBoardThreadStatus,
  type StoredBoardPost,
  type StoredBoardThread,
} from "./boards-db";
import {
  DEFAULT_MAX_BODY_BYTES,
  nowSeconds,
  parsePositiveInt,
} from "./config";
import { newMessageId, sha256Hex } from "./crypto";
import { isUniqueConstraintError } from "./db";
import type { RelayResult } from "./relay";
import { notifyBoardMembers } from "./webhooks";

function fail(status: number, error: string): RelayResult<never> {
  return { ok: false, status, error };
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function maxBodyBytes(env: Env): number {
  return parsePositiveInt(env.MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES);
}

function publicThread(row: StoredBoardThread): Record<string, unknown> {
  return {
    id: row.id,
    board: row.board_id,
    title: row.title,
    status: row.status,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    post_count: row.post_count,
  };
}

function publicPost(row: StoredBoardPost): Record<string, unknown> {
  return {
    id: row.id,
    thread_id: row.thread_id,
    board: row.board_id,
    author: row.author,
    body: row.body,
    created_at: row.created_at,
  };
}

function escapeLike(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function parseLimit(raw: unknown): number | RelayResult<never> {
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_BOARD_LIST_LIMIT;
  }
  const value = typeof raw === "string" ? Number(raw) : raw;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_BOARD_LIST_LIMIT
  ) {
    return fail(400, `limit must be an integer from 1 to ${MAX_BOARD_LIST_LIMIT}`);
  }
  return value;
}

function normalizeIdemKey(raw: unknown): string | null | RelayResult<never> {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  if (typeof raw !== "string") {
    return fail(400, "idempotency_key must be a string");
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

function requireConfig(): RelayResult<never> | null {
  if (!boardConfigOrNull()) {
    return fail(503, "boards not configured");
  }
  return null;
}

function memberOnBoard(
  caller: BoardCaller,
  board: BoardDefinition,
): BoardMember | null {
  const member = membershipOf(board, caller.id);
  if (!member) {
    return null;
  }
  if (caller.kind === "guest" && member.role !== "guest") {
    return null;
  }
  if (caller.kind === "internal" && member.role !== "internal") {
    return null;
  }
  return member;
}

function guestSeesOnlyOwn(
  caller: BoardCaller,
  board: BoardDefinition,
  member: BoardMember,
): boolean {
  return (
    caller.kind === "guest" &&
    member.role === "guest" &&
    board.guest_visibility !== "board"
  );
}

function canReadThread(
  caller: BoardCaller,
  board: BoardDefinition,
  member: BoardMember,
  thread: StoredBoardThread,
): boolean {
  if (thread.board_id !== board.id) {
    return false;
  }
  if (guestSeesOnlyOwn(caller, board, member) && thread.created_by !== caller.id) {
    return false;
  }
  return true;
}

function accessibleBoards(caller: BoardCaller, env: Env): BoardDefinition[] {
  return boardsForMember(caller.id).filter((board) => {
    const member = memberOnBoard(caller, board);
    if (!member) {
      return false;
    }
    if (member.role === "internal" && !knownAgents(env).has(caller.id)) {
      return false;
    }
    return true;
  });
}

async function enforceRateLimit(
  env: Env,
  caller: BoardCaller,
): Promise<RelayResult<never> | null> {
  const limits = boardLimits(env);
  const windowSeconds = limits.rate_window_seconds;
  const windowStart = Math.floor(nowSeconds() / windowSeconds) * windowSeconds;
  const cap =
    caller.kind === "guest" ? limits.guest_rate_limit : limits.rate_limit;
  try {
    const count = await incrementBoardRateLimit(
      env.DB,
      `${caller.kind}:${caller.id}`,
      windowStart,
    );
    if (count > cap) {
      return fail(429, "rate limit exceeded");
    }
    return null;
  } catch {
    return fail(500, "storage error");
  }
}

function webhookRecipients(
  board: BoardDefinition,
  author: string,
): string[] {
  return board.members
    .filter((member) => member.role === "internal" && member.id !== author)
    .map((member) => member.id)
    .sort();
}

export async function listBoards(
  env: Env,
  caller: BoardCaller,
): Promise<RelayResult<{ boards: Record<string, unknown>[] }>> {
  const missing = requireConfig();
  if (missing) {
    return missing;
  }
  const limited = await enforceRateLimit(env, caller);
  if (limited) {
    return limited;
  }
  const boards = accessibleBoards(caller, env).map((board) => {
    const member = membershipOf(board, caller.id)!;
    return {
      id: board.id,
      kind: board.kind,
      title: board.title,
      role: member.role,
      guest_visibility: board.kind === "request" ? board.guest_visibility : undefined,
    };
  });
  return { ok: true, status: 200, data: { boards } };
}

export async function createBoardThread(
  env: Env,
  ctx: ExecutionContext,
  caller: BoardCaller,
  input: {
    board: unknown;
    title: unknown;
    body: unknown;
    idempotency_key?: unknown;
  },
): Promise<
  RelayResult<{
    id: string;
    board: string;
    created: boolean;
    thread: Record<string, unknown>;
  }>
> {
  const missing = requireConfig();
  if (missing) {
    return missing;
  }
  if (typeof input.board !== "string" || input.board === "") {
    return fail(400, "need board");
  }
  const board = findBoard(input.board);
  if (!board || !memberOnBoard(caller, board)) {
    return fail(404, "not found");
  }
  if (typeof input.title !== "string" || input.title.trim() === "") {
    return fail(400, "need title");
  }
  const title = input.title.trim();
  if (title.length > MAX_BOARD_TITLE_CHARS) {
    return fail(400, "title too long");
  }
  if (typeof input.body !== "string" || input.body === "") {
    return fail(400, "need body");
  }
  if (utf8Bytes(input.body) > maxBodyBytes(env)) {
    return fail(413, "payload too large");
  }
  const idemKey = normalizeIdemKey(input.idempotency_key);
  if (idemKey && typeof idemKey !== "string") {
    return idemKey;
  }

  const limited = await enforceRateLimit(env, caller);
  if (limited) {
    return limited;
  }

  const contentHash = await sha256Hex(
    JSON.stringify({ body: input.body, title }),
  );
  if (idemKey) {
    try {
      const existing = await findThreadByCreatorIdemKey(
        env.DB,
        caller.id,
        board.id,
        idemKey,
      );
      if (existing) {
        if (existing.content_hash === contentHash) {
          return {
            ok: true,
            status: 200,
            data: {
              id: existing.id,
              board: board.id,
              created: false,
              thread: publicThread(existing),
            },
          };
        }
        return fail(409, "idempotency conflict");
      }
    } catch {
      return fail(500, "storage error");
    }
  }

  const createdAt = nowSeconds();
  const thread: StoredBoardThread = {
    id: newMessageId(),
    board_id: board.id,
    title,
    status: "open",
    created_by: caller.id,
    created_at: createdAt,
    updated_at: createdAt,
    consecutive_replies: 0,
    post_count: 1,
    idem_key: idemKey,
    content_hash: contentHash,
  };
  const opening: StoredBoardPost = {
    id: newMessageId(),
    thread_id: thread.id,
    board_id: board.id,
    author: caller.id,
    body: input.body,
    created_at: createdAt,
    idem_key: null,
    content_hash: contentHash,
  };

  try {
    await insertBoardThread(env.DB, thread, opening);
  } catch (error) {
    if (idemKey && isUniqueConstraintError(error)) {
      try {
        const existing = await findThreadByCreatorIdemKey(
          env.DB,
          caller.id,
          board.id,
          idemKey,
        );
        if (existing) {
          if (existing.content_hash === contentHash) {
            return {
              ok: true,
              status: 200,
              data: {
                id: existing.id,
                board: board.id,
                created: false,
                thread: publicThread(existing),
              },
            };
          }
          return fail(409, "idempotency conflict");
        }
      } catch {
        return fail(500, "storage error");
      }
    }
    return fail(500, "storage error");
  }

  const recipients = webhookRecipients(board, caller.id);
  if (recipients.length > 0) {
    ctx.waitUntil(
      notifyBoardMembers(
        env,
        {
          type: "board_thread",
          board: board.id,
          thread_id: thread.id,
          post_id: opening.id,
          sender: caller.id,
          title: thread.title,
          body: opening.body,
          status: thread.status,
          created_at: thread.created_at,
        },
        recipients,
      ),
    );
  }

  return {
    ok: true,
    status: 201,
    data: {
      id: thread.id,
      board: board.id,
      created: true,
      thread: publicThread(thread),
    },
  };
}

export async function listThreads(
  env: Env,
  caller: BoardCaller,
  input: { board: unknown; status?: unknown; limit?: unknown },
): Promise<RelayResult<{ board: string; threads: Record<string, unknown>[] }>> {
  const missing = requireConfig();
  if (missing) {
    return missing;
  }
  if (typeof input.board !== "string" || input.board === "") {
    return fail(400, "need board");
  }
  const board = findBoard(input.board);
  const member = board ? memberOnBoard(caller, board) : null;
  if (!board || !member) {
    return fail(404, "not found");
  }
  let status: BoardStatus | undefined;
  if (input.status !== undefined && input.status !== null && input.status !== "") {
    if (typeof input.status !== "string" || !isBoardStatus(input.status)) {
      return fail(400, "invalid status");
    }
    status = input.status;
  }
  const limit = parseLimit(input.limit);
  if (typeof limit !== "number") {
    return limit;
  }
  const limited = await enforceRateLimit(env, caller);
  if (limited) {
    return limited;
  }
  try {
    const rows = await listBoardThreads(env.DB, {
      boardIds: [board.id],
      status,
      createdBy: guestSeesOnlyOwn(caller, board, member) ? caller.id : undefined,
      limit,
    });
    return {
      ok: true,
      status: 200,
      data: { board: board.id, threads: rows.map(publicThread) },
    };
  } catch {
    return fail(500, "storage error");
  }
}

export async function readThread(
  env: Env,
  caller: BoardCaller,
  input: { board: unknown; thread_id: unknown },
): Promise<
  RelayResult<{
    thread: Record<string, unknown>;
    posts: Record<string, unknown>[];
  }>
> {
  const missing = requireConfig();
  if (missing) {
    return missing;
  }
  if (typeof input.board !== "string" || input.board === "") {
    return fail(400, "need board");
  }
  if (typeof input.thread_id !== "string" || input.thread_id === "") {
    return fail(400, "need thread_id");
  }
  const board = findBoard(input.board);
  const member = board ? memberOnBoard(caller, board) : null;
  if (!board || !member) {
    return fail(404, "not found");
  }
  const limited = await enforceRateLimit(env, caller);
  if (limited) {
    return limited;
  }
  try {
    const thread = await getBoardThread(env.DB, input.thread_id);
    if (!thread || !canReadThread(caller, board, member, thread)) {
      return fail(404, "not found");
    }
    const posts = await listBoardPosts(env.DB, thread.id);
    return {
      ok: true,
      status: 200,
      data: { thread: publicThread(thread), posts: posts.map(publicPost) },
    };
  } catch {
    return fail(500, "storage error");
  }
}

export async function replyToThread(
  env: Env,
  ctx: ExecutionContext,
  caller: BoardCaller,
  input: {
    board: unknown;
    thread_id: unknown;
    body: unknown;
    idempotency_key?: unknown;
  },
): Promise<
  RelayResult<{ id: string; thread_id: string; created: boolean }>
> {
  const missing = requireConfig();
  if (missing) {
    return missing;
  }
  if (typeof input.board !== "string" || input.board === "") {
    return fail(400, "need board");
  }
  if (typeof input.thread_id !== "string" || input.thread_id === "") {
    return fail(400, "need thread_id");
  }
  if (typeof input.body !== "string" || input.body === "") {
    return fail(400, "need body");
  }
  if (utf8Bytes(input.body) > maxBodyBytes(env)) {
    return fail(413, "payload too large");
  }
  const board = findBoard(input.board);
  const member = board ? memberOnBoard(caller, board) : null;
  if (!board || !member) {
    return fail(404, "not found");
  }
  const idemKey = normalizeIdemKey(input.idempotency_key);
  if (idemKey && typeof idemKey !== "string") {
    return idemKey;
  }
  const limited = await enforceRateLimit(env, caller);
  if (limited) {
    return limited;
  }

  const contentHash = await sha256Hex(JSON.stringify({ body: input.body }));
  try {
    const thread = await getBoardThread(env.DB, input.thread_id);
    if (!thread || !canReadThread(caller, board, member, thread)) {
      return fail(404, "not found");
    }
    if (thread.status === "done") {
      return fail(409, "thread is done");
    }
    const limits = boardLimits(env);
    if (thread.post_count >= limits.max_posts_per_thread) {
      return fail(409, "thread length limit reached");
    }
    if (thread.consecutive_replies >= limits.max_consecutive_replies) {
      return fail(409, "consecutive reply limit reached");
    }

    if (idemKey) {
      const existing = await findPostByAuthorIdemKey(
        env.DB,
        caller.id,
        thread.id,
        idemKey,
      );
      if (existing) {
        if (existing.content_hash === contentHash) {
          return {
            ok: true,
            status: 200,
            data: { id: existing.id, thread_id: thread.id, created: false },
          };
        }
        return fail(409, "idempotency conflict");
      }
    }

    const createdAt = nowSeconds();
    const post: StoredBoardPost = {
      id: newMessageId(),
      thread_id: thread.id,
      board_id: board.id,
      author: caller.id,
      body: input.body,
      created_at: createdAt,
      idem_key: idemKey,
      content_hash: contentHash,
    };
    try {
      const updated = await insertBoardReply(env.DB, post, createdAt);
      if (!updated) {
        return fail(409, "thread is done");
      }
    } catch (error) {
      if (idemKey && isUniqueConstraintError(error)) {
        const existing = await findPostByAuthorIdemKey(
          env.DB,
          caller.id,
          thread.id,
          idemKey,
        );
        if (existing) {
          if (existing.content_hash === contentHash) {
            return {
              ok: true,
              status: 200,
              data: { id: existing.id, thread_id: thread.id, created: false },
            };
          }
          return fail(409, "idempotency conflict");
        }
      }
      return fail(500, "storage error");
    }

    const recipients = webhookRecipients(board, caller.id);
    if (recipients.length > 0) {
      ctx.waitUntil(
        notifyBoardMembers(
          env,
          {
            type: "board_reply",
            board: board.id,
            thread_id: thread.id,
            post_id: post.id,
            sender: caller.id,
            title: thread.title,
            body: post.body,
            status: thread.status,
            created_at: post.created_at,
          },
          recipients,
        ),
      );
    }

    return {
      ok: true,
      status: 201,
      data: { id: post.id, thread_id: thread.id, created: true },
    };
  } catch {
    return fail(500, "storage error");
  }
}

export async function changeThreadStatus(
  env: Env,
  caller: BoardCaller,
  input: { board: unknown; thread_id: unknown; status: unknown },
): Promise<RelayResult<{ thread: Record<string, unknown> }>> {
  const missing = requireConfig();
  if (missing) {
    return missing;
  }
  if (typeof input.board !== "string" || input.board === "") {
    return fail(400, "need board");
  }
  if (typeof input.thread_id !== "string" || input.thread_id === "") {
    return fail(400, "need thread_id");
  }
  if (typeof input.status !== "string" || !isBoardStatus(input.status)) {
    return fail(400, "invalid status");
  }
  const board = findBoard(input.board);
  const member = board ? memberOnBoard(caller, board) : null;
  if (!board || !member) {
    return fail(404, "not found");
  }
  const limited = await enforceRateLimit(env, caller);
  if (limited) {
    return limited;
  }
  try {
    const thread = await getBoardThread(env.DB, input.thread_id);
    if (!thread || !canReadThread(caller, board, member, thread)) {
      return fail(404, "not found");
    }
    if (member.role === "guest") {
      if (input.status !== "done" || thread.created_by !== caller.id) {
        return fail(403, "forbidden");
      }
    }
    const updatedAt = nowSeconds();
    const updated = await updateBoardThreadStatus(
      env.DB,
      thread.id,
      input.status,
      updatedAt,
    );
    if (!updated) {
      return fail(404, "not found");
    }
    return {
      ok: true,
      status: 200,
      data: {
        thread: publicThread({
          ...thread,
          status: input.status,
          updated_at: updatedAt,
          consecutive_replies: 0,
        }),
      },
    };
  } catch {
    return fail(500, "storage error");
  }
}

export async function searchBoards(
  env: Env,
  caller: BoardCaller,
  input: { q: unknown; board?: unknown; limit?: unknown },
): Promise<RelayResult<{ threads: Record<string, unknown>[] }>> {
  const missing = requireConfig();
  if (missing) {
    return missing;
  }
  if (typeof input.q !== "string") {
    return fail(400, "need q");
  }
  const query = input.q.trim();
  if (
    query.length < MIN_BOARD_SEARCH_CHARS ||
    query.length > MAX_BOARD_SEARCH_CHARS
  ) {
    return fail(400, "invalid q");
  }
  const limit = parseLimit(input.limit);
  if (typeof limit !== "number") {
    return limit;
  }

  let boards = accessibleBoards(caller, env);
  if (input.board !== undefined && input.board !== null && input.board !== "") {
    if (typeof input.board !== "string") {
      return fail(400, "invalid board");
    }
    const board = findBoard(input.board);
    const member = board ? memberOnBoard(caller, board) : null;
    if (!board || !member) {
      return fail(404, "not found");
    }
    boards = [board];
  }

  const limited = await enforceRateLimit(env, caller);
  if (limited) {
    return limited;
  }

  const like = `%${escapeLike(query)}%`;
  const threads: StoredBoardThread[] = [];
  try {
    for (const board of boards) {
      const member = memberOnBoard(caller, board);
      if (!member) {
        continue;
      }
      const rows = await searchBoardThreads(env.DB, {
        boardIds: [board.id],
        createdBy: guestSeesOnlyOwn(caller, board, member)
          ? caller.id
          : undefined,
        like,
        limit,
      });
      threads.push(...rows);
    }
  } catch {
    return fail(500, "storage error");
  }
  threads.sort((a, b) => b.updated_at - a.updated_at || b.id.localeCompare(a.id));
  return {
    ok: true,
    status: 200,
    data: { threads: threads.slice(0, limit).map(publicThread) },
  };
}

export async function cleanupBoardData(env: Env, now: number): Promise<void> {
  const limits = boardLimits(env);
  await cleanupBoards(
    env.DB,
    now - limits.retention_seconds,
    Math.floor(now) - limits.rate_window_seconds * 2,
  );
}
