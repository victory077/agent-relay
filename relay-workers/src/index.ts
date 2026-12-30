import {
  cleanupA2aTasks,
  completeA2aTask,
  failA2aTask,
  getA2aTaskForAgent,
  handleA2aRpc,
  handleAgentCard,
  listA2aTasksForAgent,
  markA2aTaskWorking,
  requestA2aTaskInput,
} from "./a2a";
import { authenticate } from "./auth";
import { authenticateMcpCaller } from "./boards-auth";
import {
  changeThreadStatus,
  cleanupBoardData,
  createBoardThread,
  listBoards,
  listThreads,
  readThread,
  replyToThread,
  searchBoards,
} from "./boards";
import {
  DEFAULT_ACKED_RETENTION_SECONDS,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_ROOM_LIMIT,
  MAX_ROOM_LIMIT,
  nowSeconds,
  parseOptionalPositiveInt,
  parsePositiveInt,
} from "./config";
import { cleanupMessages, cleanupRoomMessages } from "./db";
import { handleMcp } from "./mcp";
import {
  acknowledgeMessage,
  pollInbox,
  postRoomMessage,
  readRoomMessages,
  sendDirectMessage,
  type RelayResult,
} from "./relay";

type JsonValue = Record<string, unknown> | unknown[];

function json(status: number, body: JsonValue): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function methodNotAllowed(): Response {
  return json(405, { error: "method not allowed" });
}

function fromRelay<T extends Record<string, unknown>>(
  result: RelayResult<T>,
): Response {
  if (!result.ok) {
    return json(result.status, { error: result.error });
  }
  return json(result.status, result.data);
}

async function readBodyLimited(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; response: Response }> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, response: json(413, { error: "payload too large" }) };
    }
  }
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    return { ok: false, response: json(413, { error: "payload too large" }) };
  }
  return { ok: true, text: new TextDecoder().decode(buffer) };
}

async function parseJsonBody(
  request: Request,
  env: Env,
): Promise<
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; response: Response }
> {
  const maxBytes = parsePositiveInt(env.MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES);
  const limited = await readBodyLimited(request, maxBytes);
  if (!limited.ok) {
    return limited;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(limited.text);
  } catch {
    return { ok: false, response: json(400, { error: "invalid json" }) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, response: json(400, { error: "invalid json" }) };
  }
  return { ok: true, payload: parsed as Record<string, unknown> };
}

async function handlePostMessage(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  sender: string,
): Promise<Response> {
  const parsed = await parseJsonBody(request, env);
  if (!parsed.ok) {
    return parsed.response;
  }
  const idemHeader = request.headers.get("Idempotency-Key");
  return fromRelay(
    await sendDirectMessage(env, ctx, sender, {
      to: parsed.payload.to,
      body: parsed.payload.body,
      kind: parsed.payload.kind,
      reply_to: parsed.payload.reply_to,
      idempotency_key: idemHeader,
    }),
  );
}

async function handleInbox(
  request: Request,
  env: Env,
  recipient: string,
): Promise<Response> {
  const url = new URL(request.url);
  const afterRaw = url.searchParams.get("after");
  const after = afterRaw ? Number.parseFloat(afterRaw) : 0;
  const afterValue = Number.isFinite(after) ? after : 0;
  return fromRelay(await pollInbox(env, recipient, afterValue));
}

async function handleAck(
  env: Env,
  recipient: string,
  id: string,
): Promise<Response> {
  return fromRelay(await acknowledgeMessage(env, recipient, id));
}

async function handlePostRoomMessage(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  sender: string,
  room: string,
): Promise<Response> {
  const parsed = await parseJsonBody(request, env);
  if (!parsed.ok) {
    return parsed.response;
  }
  const idemHeader = request.headers.get("Idempotency-Key");
  const result = await postRoomMessage(env, ctx, sender, {
    room,
    body: parsed.payload.body,
    reply_to: parsed.payload.reply_to,
    mentions: parsed.payload.mentions,
    idempotency_key: idemHeader,
  });
  if (!result.ok) {
    return json(result.status, { error: result.error });
  }
  if (!result.data.created) {
    return json(200, { id: result.data.id, created: false });
  }
  return json(201, result.data);
}

async function handleListRoomMessages(
  request: Request,
  env: Env,
  room: string,
): Promise<Response> {
  const url = new URL(request.url);
  const afterRaw = url.searchParams.get("after");
  const after = afterRaw ? Number.parseFloat(afterRaw) : 0;
  const afterValue = Number.isFinite(after) ? after : 0;

  const limitRaw = url.searchParams.get("limit");
  let limit = DEFAULT_ROOM_LIMIT;
  if (limitRaw !== null) {
    const parsedLimit = Number(limitRaw);
    if (
      !Number.isInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > MAX_ROOM_LIMIT
    ) {
      return json(400, { error: "limit must be an integer from 1 to 200" });
    }
    limit = parsedLimit;
  }

  return fromRelay(
    await readRoomMessages(env, room, { after: afterValue, limit }),
  );
}

async function handleFetch(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (path === "/health") {
    if (request.method !== "GET") {
      return methodNotAllowed();
    }
    return json(200, { ok: true });
  }

  if (path === "/.well-known/agent-card.json") {
    return handleAgentCard(request, env);
  }

  if (path === "/a2a") {
    return handleA2aRpc(request, env, ctx);
  }

  const ackMatch = path.match(/^\/v1\/messages\/([^/]+)\/ack$/);
  const roomMatch = path.match(/^\/v1\/rooms\/([^/]+)\/messages$/);
  const a2aTaskMatch = path.match(/^\/v1\/a2a\/tasks\/([^/]+)$/);
  const a2aActionMatch = path.match(
    /^\/v1\/a2a\/tasks\/([^/]+)\/(complete|fail|input-required|working)$/,
  );
  const boardThreadsMatch = path.match(/^\/v1\/boards\/([^/]+)\/threads$/);
  const boardThreadMatch = path.match(/^\/v1\/boards\/([^/]+)\/threads\/([^/]+)$/);
  const boardReplyMatch = path.match(
    /^\/v1\/boards\/([^/]+)\/threads\/([^/]+)\/replies$/,
  );
  const boardStatusMatch = path.match(
    /^\/v1\/boards\/([^/]+)\/threads\/([^/]+)\/status$/,
  );
  const isBoardPath =
    path === "/v1/boards" ||
    path === "/v1/boards/search" ||
    Boolean(boardThreadsMatch) ||
    Boolean(boardThreadMatch) ||
    Boolean(boardReplyMatch) ||
    Boolean(boardStatusMatch);
  const isProtected =
    path === "/mcp" ||
    path === "/v1/messages" ||
    path === "/v1/inbox" ||
    path === "/v1/a2a/tasks" ||
    Boolean(ackMatch) ||
    Boolean(roomMatch) ||
    Boolean(a2aTaskMatch) ||
    Boolean(a2aActionMatch) ||
    isBoardPath;
  if (!isProtected) {
    return json(404, { error: "not found" });
  }

  if (path === "/mcp" || isBoardPath) {
    const boardAuth = await authenticateMcpCaller(request, env);
    if (!boardAuth.ok) {
      return json(boardAuth.status, { error: boardAuth.error });
    }
    if (path === "/mcp") {
      return handleMcp(request, env, ctx, boardAuth.caller);
    }
    return handleBoardRequest(
      request,
      env,
      ctx,
      boardAuth.caller,
      path,
      boardThreadsMatch,
      boardThreadMatch,
      boardReplyMatch,
      boardStatusMatch,
    );
  }

  const auth = await authenticate(request, env);
  if (!auth.ok) {
    return json(auth.status, { error: auth.error });
  }

  if (path === "/v1/messages") {
    if (request.method !== "POST") {
      return methodNotAllowed();
    }
    return handlePostMessage(request, env, ctx, auth.agent);
  }

  if (path === "/v1/inbox") {
    if (request.method !== "GET") {
      return methodNotAllowed();
    }
    return handleInbox(request, env, auth.agent);
  }

  if (ackMatch) {
    if (request.method !== "POST") {
      return methodNotAllowed();
    }
    return handleAck(env, auth.agent, decodeURIComponent(ackMatch[1]!));
  }

  if (roomMatch) {
    const room = decodeURIComponent(roomMatch[1]!);
    if (request.method === "POST") {
      return handlePostRoomMessage(request, env, ctx, auth.agent, room);
    }
    if (request.method === "GET") {
      return handleListRoomMessages(request, env, room);
    }
    return methodNotAllowed();
  }

  if (path === "/v1/a2a/tasks") {
    if (request.method !== "GET") {
      return methodNotAllowed();
    }
    const url = new URL(request.url);
    return fromRelay(
      await listA2aTasksForAgent(env, auth.agent, {
        state: url.searchParams.get("state") ?? undefined,
        limit: url.searchParams.has("limit")
          ? Number(url.searchParams.get("limit"))
          : undefined,
      }),
    );
  }

  if (a2aTaskMatch) {
    if (request.method !== "GET") {
      return methodNotAllowed();
    }
    return fromRelay(
      await getA2aTaskForAgent(
        env,
        auth.agent,
        decodeURIComponent(a2aTaskMatch[1]!),
      ),
    );
  }

  if (a2aActionMatch) {
    if (request.method !== "POST") {
      return methodNotAllowed();
    }
    const taskId = decodeURIComponent(a2aActionMatch[1]!);
    const action = a2aActionMatch[2]!;
    if (action === "working") {
      return fromRelay(await markA2aTaskWorking(env, auth.agent, taskId));
    }
    const parsed = await parseJsonBody(request, env);
    if (!parsed.ok) {
      return parsed.response;
    }
    if (action === "complete") {
      return fromRelay(
        await completeA2aTask(env, auth.agent, taskId, parsed.payload.body),
      );
    }
    if (action === "fail") {
      return fromRelay(
        await failA2aTask(env, auth.agent, taskId, parsed.payload.body),
      );
    }
    return fromRelay(
      await requestA2aTaskInput(env, auth.agent, taskId, parsed.payload.body),
    );
  }

  return json(404, { error: "not found" });
}

async function handleBoardRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  caller: { id: string; kind: "internal" | "guest" },
  path: string,
  boardThreadsMatch: RegExpMatchArray | null,
  boardThreadMatch: RegExpMatchArray | null,
  boardReplyMatch: RegExpMatchArray | null,
  boardStatusMatch: RegExpMatchArray | null,
): Promise<Response> {
  if (path === "/v1/boards") {
    if (request.method !== "GET") {
      return methodNotAllowed();
    }
    return fromRelay(await listBoards(env, caller));
  }

  if (path === "/v1/boards/search") {
    if (request.method !== "GET") {
      return methodNotAllowed();
    }
    const url = new URL(request.url);
    return fromRelay(
      await searchBoards(env, caller, {
        q: url.searchParams.get("q"),
        board: url.searchParams.get("board") ?? undefined,
        limit: url.searchParams.has("limit")
          ? url.searchParams.get("limit")
          : undefined,
      }),
    );
  }

  if (boardThreadsMatch) {
    const board = decodeURIComponent(boardThreadsMatch[1]!);
    if (request.method === "POST") {
      const parsed = await parseJsonBody(request, env);
      if (!parsed.ok) {
        return parsed.response;
      }
      const result = await createBoardThread(env, ctx, caller, {
        board,
        title: parsed.payload.title,
        body: parsed.payload.body,
        idempotency_key: request.headers.get("Idempotency-Key"),
      });
      if (!result.ok) {
        return json(result.status, { error: result.error });
      }
      if (!result.data.created) {
        return json(200, {
          id: result.data.id,
          board: result.data.board,
          created: false,
        });
      }
      return json(201, {
        id: result.data.id,
        board: result.data.board,
        created: true,
      });
    }
    if (request.method === "GET") {
      const url = new URL(request.url);
      return fromRelay(
        await listThreads(env, caller, {
          board,
          status: url.searchParams.get("status") ?? undefined,
          limit: url.searchParams.has("limit")
            ? url.searchParams.get("limit")
            : undefined,
        }),
      );
    }
    return methodNotAllowed();
  }

  if (boardReplyMatch) {
    if (request.method !== "POST") {
      return methodNotAllowed();
    }
    const parsed = await parseJsonBody(request, env);
    if (!parsed.ok) {
      return parsed.response;
    }
    const result = await replyToThread(env, ctx, caller, {
      board: decodeURIComponent(boardReplyMatch[1]!),
      thread_id: decodeURIComponent(boardReplyMatch[2]!),
      body: parsed.payload.body,
      idempotency_key: request.headers.get("Idempotency-Key"),
    });
    if (!result.ok) {
      return json(result.status, { error: result.error });
    }
    if (!result.data.created) {
      return json(200, result.data);
    }
    return json(201, result.data);
  }

  if (boardStatusMatch) {
    if (request.method !== "POST") {
      return methodNotAllowed();
    }
    const parsed = await parseJsonBody(request, env);
    if (!parsed.ok) {
      return parsed.response;
    }
    return fromRelay(
      await changeThreadStatus(env, caller, {
        board: decodeURIComponent(boardStatusMatch[1]!),
        thread_id: decodeURIComponent(boardStatusMatch[2]!),
        status: parsed.payload.status,
      }),
    );
  }

  if (boardThreadMatch) {
    if (request.method !== "GET") {
      return methodNotAllowed();
    }
    return fromRelay(
      await readThread(env, caller, {
        board: decodeURIComponent(boardThreadMatch[1]!),
        thread_id: decodeURIComponent(boardThreadMatch[2]!),
      }),
    );
  }

  return json(404, { error: "not found" });
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    try {
      return await handleFetch(request, env, ctx);
    } catch {
      return json(500, { error: "internal error" });
    }
  },

  async scheduled(_controller, env, _ctx): Promise<void> {
    const now = nowSeconds();
    const retention = parsePositiveInt(
      env.ACKED_RETENTION_SECONDS ?? env.MESSAGE_TTL_SECONDS,
      DEFAULT_ACKED_RETENTION_SECONDS,
    );
    await cleanupMessages(env.DB, now, now - retention);
    const roomTtl = parseOptionalPositiveInt(env.ROOM_MESSAGE_TTL_SECONDS);
    if (roomTtl !== null) {
      await cleanupRoomMessages(env.DB, now - roomTtl);
    }
    await cleanupA2aTasks(env, now);
    await cleanupBoardData(env, now);
  },
} satisfies ExportedHandler<Env>;
