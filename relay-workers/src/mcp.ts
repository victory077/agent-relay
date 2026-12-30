import {
  DEFAULT_MCP_POLL_LIMIT,
  DEFAULT_MCP_PROTOCOL_VERSION,
  DEFAULT_MCP_ROOM_LIMIT,
  MAX_MCP_POLL_LIMIT,
  MAX_MCP_ROOM_LIMIT,
  MCP_MAX_REQUEST_BYTES,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
} from "./config";
import {
  completeA2aTask,
  failA2aTask,
  getA2aTaskForAgent,
  listA2aTasksForAgent,
  markA2aTaskWorking,
  requestA2aTaskInput,
} from "./a2a";
import type { BoardCaller } from "./boards-auth";
import {
  changeThreadStatus,
  createBoardThread,
  listBoards,
  listThreads,
  readThread,
  replyToThread,
  searchBoards,
} from "./boards";
import {
  acknowledgeMessage,
  pollInbox,
  postRoomMessage,
  readRoomMessages,
  sendDirectMessage,
  type RelayResult,
} from "./relay";

type JsonRpcId = string | number | null;

type JsonRpcError = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
};

type JsonRpcSuccess = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
};

const TOOLS = [
  {
    name: "relay_send",
    description:
      "Send a 1:1 message to another known agent. The sender is always the authenticated agent.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["to", "body"],
      properties: {
        to: { type: "string", description: "Recipient agent name registered in RELAY_TOKENS." },
        body: { type: "string", description: "Message body. UTF-8 size must be at most 64KB." },
        kind: {
          type: "string",
          enum: ["chat", "task", "result"],
          description: "Message kind. Defaults to chat.",
        },
        reply_to: { type: "string", description: "Optional id of the message being answered." },
        idempotency_key: {
          type: "string",
          description: "Optional sender-scoped idempotency key.",
        },
        ttl_seconds: {
          type: "integer",
          minimum: 1,
          description: "Optional TTL override in seconds.",
        },
      },
    },
  },
  {
    name: "relay_poll",
    description:
      "Poll the authenticated agent's unacked, non-expired 1:1 inbox in created_at order.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum messages to return (1..100).",
        },
      },
    },
  },
  {
    name: "relay_ack",
    description:
      "Acknowledge a 1:1 message addressed to the authenticated agent. Re-acking is idempotent.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", description: "Message id to acknowledge." },
      },
    },
  },
  {
    name: "relay_room_post",
    description:
      "Post a non-confidential message to a shared room. Do not include PII or secrets. Webhooks fire only for explicitly mentioned agents other than the sender.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["room", "body"],
      properties: {
        room: {
          type: "string",
          description: "Room name: letters, digits, hyphen, underscore, max 64 chars.",
        },
        body: { type: "string", description: "Non-confidential room message body, max 64KB UTF-8." },
        reply_to: { type: "string", description: "Optional id of the room message being answered." },
        mentions: {
          type: "array",
          items: { type: "string" },
          description: "Optional known agent names, or \"all\". Unknown names are rejected.",
        },
        idempotency_key: {
          type: "string",
          description: "Optional idempotency key scoped to sender and room.",
        },
      },
    },
  },
  {
    name: "relay_room_read",
    description:
      "Read shared room history in chronological order. Use since_id to continue after a previously seen message.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["room"],
      properties: {
        room: { type: "string", description: "Room name to read." },
        since_id: {
          type: "string",
          description: "Optional message id. Returns messages after this id.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum messages to return (1..100). Defaults to 50.",
        },
      },
    },
  },
  {
    name: "relay_a2a_list",
    description:
      "List A2A tasks assigned to the authenticated agent. Guests cannot call MCP.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        state: {
          type: "string",
          description: "Optional A2A TaskState filter, e.g. TASK_STATE_SUBMITTED.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum tasks to return (1..100). Defaults to 50.",
        },
      },
    },
  },
  {
    name: "relay_a2a_get",
    description: "Get one A2A task assigned to the authenticated agent.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", description: "A2A task id." },
      },
    },
  },
  {
    name: "relay_a2a_working",
    description: "Mark an assigned A2A task as working.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", description: "A2A task id." },
      },
    },
  },
  {
    name: "relay_a2a_complete",
    description:
      "Complete an assigned A2A task. The body becomes the task artifact visible to the guest.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id", "body"],
      properties: {
        id: { type: "string", description: "A2A task id." },
        body: { type: "string", description: "Result text stored as an artifact." },
      },
    },
  },
  {
    name: "relay_a2a_fail",
    description: "Fail an assigned A2A task with an explanatory message.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id", "body"],
      properties: {
        id: { type: "string", description: "A2A task id." },
        body: { type: "string", description: "Failure reason." },
      },
    },
  },
  {
    name: "relay_a2a_input_required",
    description:
      "Ask the A2A guest for more input. The guest continues with SendMessage using the same taskId.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id", "body"],
      properties: {
        id: { type: "string", description: "A2A task id." },
        body: { type: "string", description: "Question or missing information." },
      },
    },
  },
] as const;

const BOARD_TOOLS = [
  {
    name: "board_list",
    description:
      "List message boards the authenticated caller belongs to. Unknown boards are omitted.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "board_thread_create",
    description:
      "Create a thread on a board the caller belongs to. Request-board threads start as open.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["board", "title", "body"],
      properties: {
        board: { type: "string", description: "Board id from board_list." },
        title: { type: "string", description: "Thread title, max 200 characters." },
        body: { type: "string", description: "Opening post body, max 64KB UTF-8." },
        idempotency_key: {
          type: "string",
          description: "Optional idempotency key scoped to caller and board.",
        },
      },
    },
  },
  {
    name: "board_thread_list",
    description:
      "List threads on a board. Guests see only their own threads unless the board sets guest_visibility to board.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["board"],
      properties: {
        board: { type: "string", description: "Board id." },
        status: {
          type: "string",
          enum: ["open", "in_progress", "waiting", "done"],
          description: "Optional status filter.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum threads to return (1..100). Defaults to 50.",
        },
      },
    },
  },
  {
    name: "board_thread_read",
    description: "Read one thread and its posts if the caller is allowed to see it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["board", "thread_id"],
      properties: {
        board: { type: "string", description: "Board id." },
        thread_id: { type: "string", description: "Thread id." },
      },
    },
  },
  {
    name: "board_thread_reply",
    description:
      "Reply to a visible thread. Rejected when the thread is done or a loop/length cap is hit.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["board", "thread_id", "body"],
      properties: {
        board: { type: "string", description: "Board id." },
        thread_id: { type: "string", description: "Thread id." },
        body: { type: "string", description: "Reply body, max 64KB UTF-8." },
        idempotency_key: {
          type: "string",
          description: "Optional idempotency key scoped to caller and thread.",
        },
      },
    },
  },
  {
    name: "board_thread_status",
    description:
      "Change thread status. Internal members may set open, in_progress, waiting, or done. Guests may only close their own thread.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["board", "thread_id", "status"],
      properties: {
        board: { type: "string", description: "Board id." },
        thread_id: { type: "string", description: "Thread id." },
        status: {
          type: "string",
          enum: ["open", "in_progress", "waiting", "done"],
        },
      },
    },
  },
  {
    name: "board_search",
    description:
      "Keyword search across boards the caller can access. Guests only match threads they are allowed to read.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["q"],
      properties: {
        q: { type: "string", description: "Keyword query." },
        board: { type: "string", description: "Optional board id to restrict the search." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum threads to return (1..100). Defaults to 50.",
        },
      },
    },
  },
] as const;

const BOARD_TOOL_NAMES = new Set<string>(BOARD_TOOLS.map((tool) => tool.name));

function jsonRpc(status: number, body: JsonRpcSuccess | JsonRpcError): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function rpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): Response {
  return jsonRpc(200, {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  });
}

function rpcResult(id: JsonRpcId, result: unknown): Response {
  return jsonRpc(200, { jsonrpc: "2.0", id, result });
}

function toolResult(payload: unknown, isError = false): Record<string, unknown> {
  const result: Record<string, unknown> = {
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
  if (isError) {
    result.isError = true;
  }
  return result;
}

function toolFromRelay<T>(result: RelayResult<T>): Record<string, unknown> {
  if (!result.ok) {
    return toolResult({ error: result.error, status: result.status }, true);
  }
  return toolResult(result.data);
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(
  args: Record<string, unknown>,
  allowed: string[],
): string | null {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      return `unknown argument: ${key}`;
    }
  }
  return null;
}

function parseLimit(
  raw: unknown,
  fallback: number,
  max: number,
): number | { error: string } {
  if (raw === undefined || raw === null) {
    return fallback;
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > max) {
    return { error: `limit must be an integer from 1 to ${max}` };
  }
  return raw;
}

async function readMcpBody(
  request: Request,
): Promise<{ ok: true; text: string } | { ok: false; response: Response }> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > MCP_MAX_REQUEST_BYTES) {
      return {
        ok: false,
        response: new Response(JSON.stringify({ error: "payload too large" }), {
          status: 413,
          headers: { "Content-Type": "application/json" },
        }),
      };
    }
  }
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > MCP_MAX_REQUEST_BYTES) {
    return {
      ok: false,
      response: new Response(JSON.stringify({ error: "payload too large" }), {
        status: 413,
        headers: { "Content-Type": "application/json" },
      }),
    };
  }
  return { ok: true, text: new TextDecoder().decode(buffer) };
}

async function callTool(
  env: Env,
  ctx: ExecutionContext,
  caller: BoardCaller,
  name: unknown,
  rawArgs: unknown,
): Promise<Record<string, unknown> | { rpcInvalid: string }> {
  if (typeof name !== "string" || name === "") {
    return { rpcInvalid: "params.name is required" };
  }
  const args = rawArgs === undefined || rawArgs === null ? {} : asObject(rawArgs);
  if (!args) {
    return { rpcInvalid: "params.arguments must be an object" };
  }

  if (caller.kind === "guest" && !BOARD_TOOL_NAMES.has(name)) {
    return toolResult({ error: "forbidden", status: 403 }, true);
  }

  const agent = caller.id;

  switch (name) {
    case "relay_send": {
      const unknown = rejectUnknownKeys(args, [
        "to",
        "body",
        "kind",
        "reply_to",
        "idempotency_key",
        "ttl_seconds",
      ]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(
        await sendDirectMessage(env, ctx, agent, {
          to: args.to,
          body: args.body,
          kind: args.kind,
          reply_to: args.reply_to,
          idempotency_key: args.idempotency_key,
          ttl_seconds: args.ttl_seconds,
        }),
      );
    }
    case "relay_poll": {
      const unknown = rejectUnknownKeys(args, ["limit"]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      const limit = parseLimit(
        args.limit,
        DEFAULT_MCP_POLL_LIMIT,
        MAX_MCP_POLL_LIMIT,
      );
      if (typeof limit !== "number") {
        return toolResult({ error: limit.error }, true);
      }
      return toolFromRelay(await pollInbox(env, agent, 0, limit));
    }
    case "relay_ack": {
      const unknown = rejectUnknownKeys(args, ["id"]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(await acknowledgeMessage(env, agent, args.id));
    }
    case "relay_room_post": {
      const unknown = rejectUnknownKeys(args, [
        "room",
        "body",
        "reply_to",
        "mentions",
        "idempotency_key",
      ]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(
        await postRoomMessage(env, ctx, agent, {
          room: args.room,
          body: args.body,
          reply_to: args.reply_to,
          mentions: args.mentions,
          idempotency_key: args.idempotency_key,
        }),
      );
    }
    case "relay_room_read": {
      const unknown = rejectUnknownKeys(args, ["room", "since_id", "limit"]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      const limit = parseLimit(
        args.limit,
        DEFAULT_MCP_ROOM_LIMIT,
        MAX_MCP_ROOM_LIMIT,
      );
      if (typeof limit !== "number") {
        return toolResult({ error: limit.error }, true);
      }
      return toolFromRelay(
        await readRoomMessages(env, args.room, {
          since_id: args.since_id,
          limit,
        }),
      );
    }
    case "relay_a2a_list": {
      const unknown = rejectUnknownKeys(args, ["state", "limit"]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(
        await listA2aTasksForAgent(env, agent, {
          state: args.state,
          limit: args.limit,
        }),
      );
    }
    case "relay_a2a_get": {
      const unknown = rejectUnknownKeys(args, ["id"]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(await getA2aTaskForAgent(env, agent, args.id));
    }
    case "relay_a2a_working": {
      const unknown = rejectUnknownKeys(args, ["id"]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(await markA2aTaskWorking(env, agent, args.id));
    }
    case "relay_a2a_complete": {
      const unknown = rejectUnknownKeys(args, ["id", "body"]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(
        await completeA2aTask(env, agent, args.id, args.body),
      );
    }
    case "relay_a2a_fail": {
      const unknown = rejectUnknownKeys(args, ["id", "body"]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(await failA2aTask(env, agent, args.id, args.body));
    }
    case "relay_a2a_input_required": {
      const unknown = rejectUnknownKeys(args, ["id", "body"]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(
        await requestA2aTaskInput(env, agent, args.id, args.body),
      );
    }
    case "board_list": {
      const unknown = rejectUnknownKeys(args, []);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(await listBoards(env, caller));
    }
    case "board_thread_create": {
      const unknown = rejectUnknownKeys(args, [
        "board",
        "title",
        "body",
        "idempotency_key",
      ]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(
        await createBoardThread(env, ctx, caller, {
          board: args.board,
          title: args.title,
          body: args.body,
          idempotency_key: args.idempotency_key,
        }),
      );
    }
    case "board_thread_list": {
      const unknown = rejectUnknownKeys(args, ["board", "status", "limit"]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(
        await listThreads(env, caller, {
          board: args.board,
          status: args.status,
          limit: args.limit,
        }),
      );
    }
    case "board_thread_read": {
      const unknown = rejectUnknownKeys(args, ["board", "thread_id"]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(
        await readThread(env, caller, {
          board: args.board,
          thread_id: args.thread_id,
        }),
      );
    }
    case "board_thread_reply": {
      const unknown = rejectUnknownKeys(args, [
        "board",
        "thread_id",
        "body",
        "idempotency_key",
      ]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(
        await replyToThread(env, ctx, caller, {
          board: args.board,
          thread_id: args.thread_id,
          body: args.body,
          idempotency_key: args.idempotency_key,
        }),
      );
    }
    case "board_thread_status": {
      const unknown = rejectUnknownKeys(args, ["board", "thread_id", "status"]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(
        await changeThreadStatus(env, caller, {
          board: args.board,
          thread_id: args.thread_id,
          status: args.status,
        }),
      );
    }
    case "board_search": {
      const unknown = rejectUnknownKeys(args, ["q", "board", "limit"]);
      if (unknown) {
        return toolResult({ error: unknown }, true);
      }
      return toolFromRelay(
        await searchBoards(env, caller, {
          q: args.q,
          board: args.board,
          limit: args.limit,
        }),
      );
    }
    default:
      return toolResult({ error: `unknown tool: ${name}` }, true);
  }
}

export async function handleMcp(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  caller: BoardCaller,
): Promise<Response> {
  if (request.method === "GET") {
    return new Response(JSON.stringify({ error: "method not allowed" }), {
      status: 405,
      headers: {
        "Content-Type": "application/json",
        Allow: "POST",
      },
    });
  }
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "method not allowed" }), {
      status: 405,
      headers: {
        "Content-Type": "application/json",
        Allow: "POST",
      },
    });
  }

  const limited = await readMcpBody(request);
  if (!limited.ok) {
    return limited.response;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(limited.text);
  } catch {
    return rpcError(null, -32700, "Parse error");
  }

  const message = asObject(parsed);
  if (!message) {
    return rpcError(null, -32600, "Invalid Request");
  }
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    const id =
      message.id === undefined
        ? null
        : typeof message.id === "string" ||
            typeof message.id === "number" ||
            message.id === null
          ? message.id
          : null;
    return rpcError(id, -32600, "Invalid Request");
  }

  const method = message.method;
  const hasId = Object.prototype.hasOwnProperty.call(message, "id");
  const id: JsonRpcId =
    typeof message.id === "string" ||
    typeof message.id === "number" ||
    message.id === null
      ? message.id
      : null;

  if (!hasId || method.startsWith("notifications/")) {
    return new Response(null, { status: 202 });
  }

  if (message.id !== null && typeof message.id !== "string" && typeof message.id !== "number") {
    return rpcError(null, -32600, "Invalid Request");
  }

  try {
    switch (method) {
      case "initialize": {
        const params = asObject(message.params) ?? {};
        const requested = params.protocolVersion;
        const protocolVersion =
          typeof requested === "string" &&
          (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(
            requested,
          )
            ? requested
            : DEFAULT_MCP_PROTOCOL_VERSION;
        return rpcResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "agent-relay", version: "1.0.0" },
        });
      }
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, {
          tools: caller.kind === "guest" ? BOARD_TOOLS : [...TOOLS, ...BOARD_TOOLS],
        });
      case "tools/call": {
        const params = asObject(message.params);
        if (!params) {
          return rpcError(id, -32602, "Invalid params");
        }
        const called = await callTool(
          env,
          ctx,
          caller,
          params.name,
          params.arguments,
        );
        if ("rpcInvalid" in called) {
          return rpcError(id, -32602, "Invalid params", called.rpcInvalid);
        }
        return rpcResult(id, called);
      }
      default:
        return rpcError(id, -32601, "Method not found");
    }
  } catch {
    return rpcError(id, -32603, "Internal error");
  }
}
