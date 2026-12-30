import {
  A2A_PROTOCOL_VERSION,
  a2aEnabled,
  a2aPublicBaseUrl,
  a2aRateLimit,
  a2aRateWindowSeconds,
  a2aTaskRetentionSeconds,
  listA2aGuests,
  type A2aGuest,
} from "./a2a-config";
import { authenticateA2aGuest } from "./a2a-auth";
import {
  cleanupA2a,
  countA2aTasks,
  findA2aMessageId,
  getA2aTask,
  incrementA2aRateLimit,
  insertA2aMessageId,
  insertA2aTask,
  listA2aTasks,
  updateA2aTask,
  type StoredA2aTask,
} from "./a2a-db";
import {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_TTL_SECONDS,
  nowSeconds,
  parsePositiveInt,
} from "./config";
import { sha256Hex } from "./crypto";
import { insertMessage, isUniqueConstraintError, type StoredMessage } from "./db";
import type { RelayResult } from "./relay";
import { notifyRecipient } from "./webhooks";

type JsonRpcId = string | number | null;

type JsonObject = Record<string, unknown>;

export const TERMINAL_STATES = new Set([
  "TASK_STATE_COMPLETED",
  "TASK_STATE_FAILED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_REJECTED",
]);

const CANCELABLE_STATES = new Set([
  "TASK_STATE_SUBMITTED",
  "TASK_STATE_WORKING",
  "TASK_STATE_INPUT_REQUIRED",
  "TASK_STATE_AUTH_REQUIRED",
]);

const CONTINUABLE_STATES = new Set([
  "TASK_STATE_SUBMITTED",
  "TASK_STATE_WORKING",
  "TASK_STATE_INPUT_REQUIRED",
  "TASK_STATE_AUTH_REQUIRED",
]);

const TASK_STATES = new Set([
  "TASK_STATE_SUBMITTED",
  "TASK_STATE_WORKING",
  "TASK_STATE_COMPLETED",
  "TASK_STATE_FAILED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_INPUT_REQUIRED",
  "TASK_STATE_REJECTED",
  "TASK_STATE_AUTH_REQUIRED",
]);

const A2A_ERRORS = {
  TaskNotFoundError: { code: -32001, message: "Task not found" },
  TaskNotCancelableError: { code: -32002, message: "Task not cancelable" },
  PushNotificationNotSupportedError: {
    code: -32003,
    message: "Push Notification is not supported",
  },
  UnsupportedOperationError: {
    code: -32004,
    message: "This operation is not supported",
  },
  ContentTypeNotSupportedError: {
    code: -32005,
    message: "Incompatible content types",
  },
  VersionNotSupportedError: {
    code: -32009,
    message: "Protocol version not supported",
  },
} as const;

function json(status: number, body: unknown, extra?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extra },
  });
}

function rpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): Response {
  return json(200, {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  });
}

function rpcResult(id: JsonRpcId, result: unknown): Response {
  return json(200, { jsonrpc: "2.0", id, result });
}

function a2aError(
  id: JsonRpcId,
  name: keyof typeof A2A_ERRORS,
  metadata?: Record<string, string>,
): Response {
  const mapped = A2A_ERRORS[name];
  const reasons: Record<keyof typeof A2A_ERRORS, string> = {
    TaskNotFoundError: "TASK_NOT_FOUND",
    TaskNotCancelableError: "TASK_NOT_CANCELABLE",
    PushNotificationNotSupportedError: "PUSH_NOTIFICATION_NOT_SUPPORTED",
    UnsupportedOperationError: "UNSUPPORTED_OPERATION",
    ContentTypeNotSupportedError: "CONTENT_TYPE_NOT_SUPPORTED",
    VersionNotSupportedError: "VERSION_NOT_SUPPORTED",
  };
  return rpcError(id, mapped.code, mapped.message, [
    {
      "@type": "type.googleapis.com/google.rpc.ErrorInfo",
      reason: reasons[name],
      domain: "a2a-protocol.org",
      ...(metadata ? { metadata } : {}),
    },
  ]);
}

function asObject(value: unknown): JsonObject | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as JsonObject;
}

function isoTimestamp(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function maxBodyBytes(env: Env): number {
  return parsePositiveInt(env.MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES);
}

export function requestedA2aVersion(request: Request): string {
  const header = request.headers.get("A2A-Version")?.trim() ?? "";
  if (header) {
    return header;
  }
  const url = new URL(request.url);
  return url.searchParams.get("A2A-Version")?.trim() ?? "";
}

export function isSupportedA2aVersion(version: string): boolean {
  if (!version) {
    return false;
  }
  const [major, minor] = version.split(".");
  return major === "1" && (minor === undefined || minor === "0");
}

function historyOf(task: StoredA2aTask): JsonObject[] {
  const parsed = parseJson<unknown>(task.history_json, []);
  return Array.isArray(parsed)
    ? parsed.filter((item): item is JsonObject => Boolean(asObject(item)))
    : [];
}

function artifactsOf(task: StoredA2aTask): JsonObject[] {
  const parsed = parseJson<unknown>(task.artifacts_json, []);
  return Array.isArray(parsed)
    ? parsed.filter((item): item is JsonObject => Boolean(asObject(item)))
    : [];
}

function applyHistoryLength(
  history: JsonObject[],
  historyLength: unknown,
): JsonObject[] | undefined {
  if (historyLength === undefined || historyLength === null) {
    return history;
  }
  if (typeof historyLength !== "number" || !Number.isInteger(historyLength)) {
    return undefined;
  }
  if (historyLength < 0) {
    return undefined;
  }
  if (historyLength === 0) {
    return undefined;
  }
  return history.slice(-historyLength);
}

export function publicA2aTask(
  task: StoredA2aTask,
  options: {
    historyLength?: unknown;
    includeArtifacts?: boolean;
    omitHistoryWhenZero?: boolean;
  } = {},
): JsonObject {
  const history = applyHistoryLength(historyOf(task), options.historyLength);
  const out: JsonObject = {
    id: task.id,
    contextId: task.context_id,
    status: {
      state: task.state,
      timestamp: isoTimestamp(task.updated_at),
    },
  };
  const statusMessage = parseJson<JsonObject | null>(
    task.status_message_json,
    null,
  );
  if (statusMessage) {
    (out.status as JsonObject).message = statusMessage;
  }
  if (options.includeArtifacts !== false) {
    out.artifacts = artifactsOf(task);
  }
  if (history !== undefined) {
    out.history = history;
  }
  const metadata = parseJson<JsonObject | null>(task.metadata_json, null);
  if (metadata) {
    out.metadata = metadata;
  }
  return out;
}

function textFromParts(parts: unknown):
  | { ok: true; text: string; parts: JsonObject[] }
  | { ok: false; code: "invalid" | "content" } {
  if (!Array.isArray(parts) || parts.length === 0) {
    return { ok: false, code: "invalid" };
  }
  const normalized: JsonObject[] = [];
  const texts: string[] = [];
  for (const raw of parts) {
    const part = asObject(raw);
    if (!part) {
      return { ok: false, code: "invalid" };
    }
    const keys = ["text", "raw", "url", "data"].filter((key) =>
      Object.prototype.hasOwnProperty.call(part, key),
    );
    if (keys.length !== 1) {
      return { ok: false, code: "invalid" };
    }
    if (keys[0] === "raw" || keys[0] === "url") {
      return { ok: false, code: "content" };
    }
    if (keys[0] === "text") {
      if (typeof part.text !== "string") {
        return { ok: false, code: "invalid" };
      }
      texts.push(part.text);
      normalized.push(part);
      continue;
    }
    texts.push(JSON.stringify(part.data));
    normalized.push(part);
  }
  return { ok: true, text: texts.join("\n"), parts: normalized };
}

function resolveTarget(
  guest: A2aGuest,
  tenant: unknown,
): string | { error: string } {
  if (guest.targets.length === 1) {
    const only = guest.targets[0]!;
    if (typeof tenant === "string" && tenant && tenant !== only) {
      return { error: "tenant is not allowed" };
    }
    return only;
  }
  if (typeof tenant !== "string" || !guest.targets.includes(tenant)) {
    return { error: "tenant must name an allowed target" };
  }
  return tenant;
}

async function enqueueInbox(
  env: Env,
  ctx: ExecutionContext,
  input: {
    sender: string;
    recipient: string;
    body: string;
    replyTo: string;
  },
): Promise<string | null> {
  if (utf8Bytes(input.body) > maxBodyBytes(env)) {
    return null;
  }
  const createdAt = nowSeconds();
  const ttl = parsePositiveInt(env.MESSAGE_TTL_SECONDS, DEFAULT_TTL_SECONDS);
  const message: StoredMessage = {
    id: crypto.randomUUID().replace(/-/g, ""),
    sender: input.sender,
    recipient: input.recipient,
    kind: "task",
    body: input.body,
    reply_to: input.replyTo,
    idem_key: null,
    content_hash: await sha256Hex(
      JSON.stringify({
        body: input.body,
        kind: "task",
        reply_to: input.replyTo,
        to: input.recipient,
      }),
    ),
    created_at: createdAt,
    expires_at: createdAt + ttl,
    acked_at: null,
  };
  await insertMessage(env.DB, message);
  ctx.waitUntil(
    notifyRecipient(env, {
      id: message.id,
      sender: message.sender,
      to: message.recipient,
      kind: message.kind,
      body: message.body,
      reply_to: input.replyTo,
      created_at: message.created_at,
    }),
  );
  return message.id;
}

function inboxBody(taskId: string, guest: string, text: string, event: string): string {
  return [
    `[A2A ${event} task ${taskId} from guest ${guest}]`,
    text,
    `Complete with relay_a2a_complete / REST POST /v1/a2a/tasks/${taskId}/complete using task_id=${taskId}.`,
  ].join("\n");
}

async function enforceRateLimit(
  env: Env,
  guest: string,
): Promise<boolean> {
  const windowSeconds = a2aRateWindowSeconds(env);
  const windowStart = Math.floor(nowSeconds() / windowSeconds) * windowSeconds;
  const count = await incrementA2aRateLimit(env.DB, guest, windowStart);
  return count <= a2aRateLimit(env);
}

function parseHistoryLength(raw: unknown): unknown {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  return raw;
}

async function sendMessage(
  env: Env,
  ctx: ExecutionContext,
  guest: A2aGuest,
  params: JsonObject,
  id: JsonRpcId,
): Promise<Response> {
  const message = asObject(params.message);
  if (!message) {
    return rpcError(id, -32602, "Invalid parameters");
  }
  if (typeof message.messageId !== "string" || message.messageId === "") {
    return rpcError(id, -32602, "Invalid parameters");
  }
  if (message.role !== "ROLE_USER") {
    return rpcError(id, -32602, "Invalid parameters");
  }
  const extracted = textFromParts(message.parts);
  if (!extracted.ok) {
    if (extracted.code === "content") {
      return a2aError(id, "ContentTypeNotSupportedError");
    }
    return rpcError(id, -32602, "Invalid parameters");
  }
  if (utf8Bytes(extracted.text) > maxBodyBytes(env)) {
    return rpcError(id, -32602, "Invalid parameters");
  }

  const configuration = asObject(params.configuration) ?? {};
  if (configuration.taskPushNotificationConfig) {
    return a2aError(id, "PushNotificationNotSupportedError");
  }

  const targetOrError = resolveTarget(guest, params.tenant);
  if (typeof targetOrError !== "string") {
    return rpcError(id, -32602, "Invalid parameters");
  }
  const target = targetOrError;

  const contentHash = await sha256Hex(
    JSON.stringify({
      contextId: message.contextId ?? "",
      parts: extracted.parts,
      taskId: message.taskId ?? "",
      text: extracted.text,
    }),
  );
  const existingId = await findA2aMessageId(
    env.DB,
    guest.name,
    message.messageId,
  );
  if (existingId) {
    if (existingId.content_hash !== contentHash) {
      return rpcError(id, -32602, "Invalid parameters");
    }
    const existingTask = await getA2aTask(env.DB, existingId.task_id);
    if (!existingTask || existingTask.guest !== guest.name) {
      return a2aError(id, "TaskNotFoundError");
    }
    return rpcResult(id, {
      task: publicA2aTask(existingTask, {
        historyLength: parseHistoryLength(configuration.historyLength),
      }),
    });
  }

  const now = nowSeconds();
  let task: StoredA2aTask;
  const inbound: JsonObject = {
    messageId: message.messageId,
    role: "ROLE_USER",
    parts: extracted.parts,
  };

  if (typeof message.taskId === "string" && message.taskId) {
    const current = await getA2aTask(env.DB, message.taskId);
    if (!current || current.guest !== guest.name) {
      return a2aError(id, "TaskNotFoundError", { taskId: message.taskId });
    }
    if (
      typeof message.contextId === "string" &&
      message.contextId &&
      message.contextId !== current.context_id
    ) {
      return rpcError(id, -32602, "Invalid parameters");
    }
    if (TERMINAL_STATES.has(current.state)) {
      return a2aError(id, "UnsupportedOperationError", { taskId: current.id });
    }
    if (!CONTINUABLE_STATES.has(current.state)) {
      return a2aError(id, "UnsupportedOperationError", { taskId: current.id });
    }
    inbound.taskId = current.id;
    inbound.contextId = current.context_id;
    const history = historyOf(current);
    history.push(inbound);
    task = {
      ...current,
      state: "TASK_STATE_SUBMITTED",
      status_message_json: null,
      history_json: JSON.stringify(history),
      updated_at: now,
    };
    await updateA2aTask(env.DB, task);
  } else {
    const contextId =
      typeof message.contextId === "string" && message.contextId
        ? message.contextId
        : crypto.randomUUID();
    const taskId = crypto.randomUUID();
    inbound.taskId = taskId;
    inbound.contextId = contextId;
    task = {
      id: taskId,
      context_id: contextId,
      guest: guest.name,
      target,
      state: "TASK_STATE_SUBMITTED",
      status_message_json: null,
      artifacts_json: "[]",
      history_json: JSON.stringify([inbound]),
      metadata_json: asObject(params.metadata)
        ? JSON.stringify(params.metadata)
        : asObject(message.metadata)
          ? JSON.stringify(message.metadata)
          : null,
      created_at: now,
      updated_at: now,
    };
    await insertA2aTask(env.DB, task);
  }

  try {
    await insertA2aMessageId(
      env.DB,
      guest.name,
      message.messageId,
      task.id,
      contentHash,
    );
  } catch (error) {
    if (!isUniqueConstraintError(error)) {
      throw error;
    }
  }

  await enqueueInbox(env, ctx, {
    sender: guest.name,
    recipient: task.target,
    body: inboxBody(task.id, guest.name, extracted.text, "request"),
    replyTo: task.id,
  });

  return rpcResult(id, {
    task: publicA2aTask(task, {
      historyLength: parseHistoryLength(configuration.historyLength),
    }),
  });
}

async function getTaskForGuest(
  env: Env,
  guest: A2aGuest,
  params: JsonObject,
  id: JsonRpcId,
): Promise<Response> {
  if (typeof params.id !== "string" || params.id === "") {
    return rpcError(id, -32602, "Invalid parameters");
  }
  const task = await getA2aTask(env.DB, params.id);
  if (!task || task.guest !== guest.name) {
    return a2aError(id, "TaskNotFoundError", { taskId: params.id });
  }
  return rpcResult(
    id,
    publicA2aTask(task, { historyLength: parseHistoryLength(params.historyLength) }),
  );
}

function encodePageToken(task: StoredA2aTask): string {
  return btoa(`${task.updated_at}|${task.id}`);
}

function decodePageToken(
  raw: unknown,
): { updatedAt: number; id: string } | null | { error: true } {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  if (typeof raw !== "string") {
    return { error: true };
  }
  try {
    const decoded = atob(raw);
    const idx = decoded.lastIndexOf("|");
    if (idx <= 0) {
      return { error: true };
    }
    const updatedAt = Number(decoded.slice(0, idx));
    const id = decoded.slice(idx + 1);
    if (!Number.isFinite(updatedAt) || !id) {
      return { error: true };
    }
    return { updatedAt, id };
  } catch {
    return { error: true };
  }
}

async function listTasksForGuest(
  env: Env,
  guest: A2aGuest,
  params: JsonObject,
  id: JsonRpcId,
): Promise<Response> {
  let pageSize = 50;
  if (params.pageSize !== undefined && params.pageSize !== null && params.pageSize !== 0) {
    if (
      typeof params.pageSize !== "number" ||
      !Number.isInteger(params.pageSize) ||
      params.pageSize < 1 ||
      params.pageSize > 100
    ) {
      return rpcError(id, -32602, "Invalid parameters");
    }
    pageSize = params.pageSize;
  }
  if (
    params.status !== undefined &&
    params.status !== null &&
    params.status !== "" &&
    params.status !== "TASK_STATE_UNSPECIFIED" &&
    params.status !== "UNRECOGNIZED" &&
    (typeof params.status !== "string" || !TASK_STATES.has(params.status))
  ) {
    return rpcError(id, -32602, "Invalid parameters");
  }
  const cursor = decodePageToken(params.pageToken);
  if (cursor && "error" in cursor) {
    return rpcError(id, -32602, "Invalid parameters");
  }
  let statusTimestampAfter: number | undefined;
  if (
    params.statusTimestampAfter !== undefined &&
    params.statusTimestampAfter !== null
  ) {
    if (typeof params.statusTimestampAfter !== "string") {
      return rpcError(id, -32602, "Invalid parameters");
    }
    const parsed = Date.parse(params.statusTimestampAfter);
    if (!Number.isFinite(parsed)) {
      return rpcError(id, -32602, "Invalid parameters");
    }
    statusTimestampAfter = parsed / 1000;
  }
  const includeArtifacts = params.includeArtifacts === true;
  const filter = {
    guest: guest.name,
    contextId:
      typeof params.contextId === "string" && params.contextId
        ? params.contextId
        : undefined,
    state:
      typeof params.status === "string" && TASK_STATES.has(params.status)
        ? params.status
        : undefined,
    statusTimestampAfter,
  };
  const rows = await listA2aTasks(env.DB, {
    ...filter,
    pageSize: pageSize + 1,
    cursorUpdatedAt: cursor && !("error" in cursor) ? cursor.updatedAt : undefined,
    cursorId: cursor && !("error" in cursor) ? cursor.id : undefined,
  });
  const page = rows.slice(0, pageSize);
  const next = rows.length > pageSize ? encodePageToken(page[page.length - 1]!) : "";
  const totalSize = await countA2aTasks(env.DB, filter);
  return rpcResult(id, {
    tasks: page.map((task) =>
      publicA2aTask(task, {
        historyLength: parseHistoryLength(params.historyLength),
        includeArtifacts,
      }),
    ),
    nextPageToken: next,
    pageSize,
    totalSize,
  });
}

async function cancelTaskForGuest(
  env: Env,
  ctx: ExecutionContext,
  guest: A2aGuest,
  params: JsonObject,
  id: JsonRpcId,
): Promise<Response> {
  if (typeof params.id !== "string" || params.id === "") {
    return rpcError(id, -32602, "Invalid parameters");
  }
  const task = await getA2aTask(env.DB, params.id);
  if (!task || task.guest !== guest.name) {
    return a2aError(id, "TaskNotFoundError", { taskId: params.id });
  }
  if (!CANCELABLE_STATES.has(task.state)) {
    return a2aError(id, "TaskNotCancelableError", { taskId: task.id });
  }
  const now = nowSeconds();
  const updated: StoredA2aTask = {
    ...task,
    state: "TASK_STATE_CANCELED",
    updated_at: now,
  };
  await updateA2aTask(env.DB, updated);
  await enqueueInbox(env, ctx, {
    sender: guest.name,
    recipient: task.target,
    body: inboxBody(task.id, guest.name, "The guest canceled this task.", "cancel"),
    replyTo: task.id,
  });
  return rpcResult(id, publicA2aTask(updated));
}

export function buildAgentCard(request: Request, env: Env): JsonObject {
  const base = a2aPublicBaseUrl(request, env);
  const guests = listA2aGuests(env);
  const securitySchemes: JsonObject = {};
  const securityRequirements: JsonObject[] = [];
  if (guests.some((guest) => guest.token)) {
    securitySchemes.guestBearer = {
      httpAuthSecurityScheme: {
        scheme: "Bearer",
        description:
          "Per-guest bearer token configured in A2A_GUEST_TOKENS. Independent of RELAY_TOKENS.",
      },
    };
    securityRequirements.push({ schemes: { guestBearer: { list: [] } } });
  }
  if (guests.some((guest) => guest.accessClientId)) {
    securitySchemes.cloudflareAccess = {
      apiKeySecurityScheme: {
        description:
          "Cloudflare Access service token. Send CF-Access-Client-Id and CF-Access-Client-Secret.",
        location: "header",
        name: "CF-Access-Client-Id",
      },
    };
    securityRequirements.push({ schemes: { cloudflareAccess: { list: [] } } });
  }

  return {
    name: "agent-relay",
    description:
      "A2A 1.0 gateway that delivers guest requests to the owner's assistant through a persistent inbox. Streaming and push notifications are not supported. SendMessage always returns immediately.",
    supportedInterfaces: [
      {
        url: `${base}/a2a`,
        protocolBinding: "JSONRPC",
        protocolVersion: A2A_PROTOCOL_VERSION,
      },
    ],
    version: "1.0.0",
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
    },
    securitySchemes,
    securityRequirements,
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain", "application/json"],
    skills: [
      {
        id: "relay-to-assistant",
        name: "Relay to assistant",
        description:
          "Submit a request for the owner's assistant. Poll GetTask until the task is completed, failed, or asks for more input.",
        tags: ["relay", "assistant", "a2a"],
        examples: ["Please summarize tomorrow's schedule."],
        inputModes: ["text/plain", "application/json"],
        outputModes: ["text/plain", "application/json"],
      },
    ],
  };
}

export async function handleAgentCard(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!a2aEnabled(env)) {
    return json(404, { error: "not found" });
  }
  if (request.method !== "GET") {
    return json(405, { error: "method not allowed" }, { Allow: "GET" });
  }
  const card = buildAgentCard(request, env);
  const body = JSON.stringify(card);
  const etag = `"${await sha256Hex(body)}"`;
  if (request.headers.get("If-None-Match") === etag) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etag, "Cache-Control": "public, max-age=60" },
    });
  }
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=60",
      ETag: etag,
    },
  });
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

export async function handleA2aRpc(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (!a2aEnabled(env)) {
    return json(404, { error: "not found" });
  }
  if (request.method !== "POST") {
    return json(405, { error: "method not allowed" }, { Allow: "POST" });
  }

  const auth = await authenticateA2aGuest(request, env);
  if (!auth.ok) {
    return json(auth.status, { error: auth.error }, {
      "WWW-Authenticate": "Bearer",
    });
  }

  if (!(await enforceRateLimit(env, auth.guest.name))) {
    return json(429, { error: "rate limit exceeded" });
  }

  const limited = await readBodyLimited(
    request,
    Math.max(maxBodyBytes(env) * 2, 128 * 1024),
  );
  if (!limited.ok) {
    return limited.response;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(limited.text);
  } catch {
    return rpcError(null, -32700, "Invalid JSON payload");
  }
  const message = asObject(parsed);
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return rpcError(null, -32600, "Request payload validation error");
  }
  const id: JsonRpcId =
    typeof message.id === "string" ||
    typeof message.id === "number" ||
    message.id === null
      ? message.id
      : null;
  const version = requestedA2aVersion(request);
  if (!isSupportedA2aVersion(version)) {
    return rpcError(id, -32009, "Protocol version not supported", [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "VERSION_NOT_SUPPORTED",
        domain: "a2a-protocol.org",
        metadata: { requested: version || "0.3" },
      },
    ]);
  }
  const params = message.params === undefined ? {} : asObject(message.params);
  if (message.params !== undefined && !params) {
    return rpcError(id, -32602, "Invalid parameters");
  }

  try {
    switch (message.method) {
      case "SendMessage":
        return await sendMessage(env, ctx, auth.guest, params ?? {}, id);
      case "GetTask":
        return await getTaskForGuest(env, auth.guest, params ?? {}, id);
      case "ListTasks":
        return await listTasksForGuest(env, auth.guest, params ?? {}, id);
      case "CancelTask":
        return await cancelTaskForGuest(env, ctx, auth.guest, params ?? {}, id);
      case "SendStreamingMessage":
      case "SubscribeToTask":
      case "GetExtendedAgentCard":
        return a2aError(id, "UnsupportedOperationError");
      case "CreateTaskPushNotificationConfig":
      case "GetTaskPushNotificationConfig":
      case "ListTaskPushNotificationConfigs":
      case "DeleteTaskPushNotificationConfig":
        return a2aError(id, "PushNotificationNotSupportedError");
      default:
        return rpcError(id, -32601, "Method not found");
    }
  } catch {
    return rpcError(id, -32603, "Internal error");
  }
}

function fail(status: number, error: string): RelayResult<never> {
  return { ok: false, status, error };
}

function agentMessage(
  task: StoredA2aTask,
  text: string,
): JsonObject {
  return {
    messageId: crypto.randomUUID(),
    contextId: task.context_id,
    taskId: task.id,
    role: "ROLE_AGENT",
    parts: [{ text }],
  };
}

export async function listA2aTasksForAgent(
  env: Env,
  agent: string,
  options: { state?: unknown; limit?: unknown } = {},
): Promise<RelayResult<{ tasks: JsonObject[] }>> {
  let limit = 50;
  if (options.limit !== undefined && options.limit !== null) {
    if (
      typeof options.limit !== "number" ||
      !Number.isInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > 100
    ) {
      return fail(400, "limit must be an integer from 1 to 100");
    }
    limit = options.limit;
  }
  if (
    options.state !== undefined &&
    options.state !== null &&
    (typeof options.state !== "string" || !TASK_STATES.has(options.state))
  ) {
    return fail(400, "invalid state");
  }
  try {
    const rows = await listA2aTasks(env.DB, {
      target: agent,
      state: typeof options.state === "string" ? options.state : undefined,
      pageSize: limit,
    });
    return {
      ok: true,
      status: 200,
      data: {
        tasks: rows.map((task) => ({
          ...publicA2aTask(task),
          guest: task.guest,
          target: task.target,
        })),
      },
    };
  } catch {
    return fail(500, "storage error");
  }
}

export async function getA2aTaskForAgent(
  env: Env,
  agent: string,
  id: unknown,
): Promise<RelayResult<JsonObject>> {
  if (typeof id !== "string" || id === "") {
    return fail(400, "need id");
  }
  try {
    const task = await getA2aTask(env.DB, id);
    if (!task || task.target !== agent) {
      return fail(404, "not found");
    }
    return {
      ok: true,
      status: 200,
      data: { ...publicA2aTask(task), guest: task.guest, target: task.target },
    };
  } catch {
    return fail(500, "storage error");
  }
}

async function transitionTask(
  env: Env,
  agent: string,
  id: unknown,
  nextState: string,
  body: unknown,
  withArtifact: boolean,
): Promise<RelayResult<JsonObject>> {
  if (typeof id !== "string" || id === "") {
    return fail(400, "need id");
  }
  if (typeof body !== "string" || body === "") {
    return fail(400, "need body");
  }
  if (utf8Bytes(body) > maxBodyBytes(env)) {
    return fail(413, "payload too large");
  }
  try {
    const task = await getA2aTask(env.DB, id);
    if (!task || task.target !== agent) {
      return fail(404, "not found");
    }
    if (TERMINAL_STATES.has(task.state)) {
      return fail(409, "task is already terminal");
    }
    const now = nowSeconds();
    const reply = agentMessage(task, body);
    const history = historyOf(task);
    history.push(reply);
    const artifacts = artifactsOf(task);
    if (withArtifact) {
      artifacts.push({
        artifactId: crypto.randomUUID(),
        name: "result",
        parts: [{ text: body }],
      });
    }
    const updated: StoredA2aTask = {
      ...task,
      state: nextState,
      status_message_json: JSON.stringify(reply),
      artifacts_json: JSON.stringify(artifacts),
      history_json: JSON.stringify(history),
      updated_at: now,
    };
    await updateA2aTask(env.DB, updated);
    return {
      ok: true,
      status: 200,
      data: { ...publicA2aTask(updated), guest: task.guest, target: task.target },
    };
  } catch {
    return fail(500, "storage error");
  }
}

export async function completeA2aTask(
  env: Env,
  agent: string,
  id: unknown,
  body: unknown,
): Promise<RelayResult<JsonObject>> {
  return transitionTask(env, agent, id, "TASK_STATE_COMPLETED", body, true);
}

export async function failA2aTask(
  env: Env,
  agent: string,
  id: unknown,
  body: unknown,
): Promise<RelayResult<JsonObject>> {
  return transitionTask(env, agent, id, "TASK_STATE_FAILED", body, false);
}

export async function requestA2aTaskInput(
  env: Env,
  agent: string,
  id: unknown,
  body: unknown,
): Promise<RelayResult<JsonObject>> {
  return transitionTask(env, agent, id, "TASK_STATE_INPUT_REQUIRED", body, false);
}

export async function markA2aTaskWorking(
  env: Env,
  agent: string,
  id: unknown,
): Promise<RelayResult<JsonObject>> {
  if (typeof id !== "string" || id === "") {
    return fail(400, "need id");
  }
  try {
    const task = await getA2aTask(env.DB, id);
    if (!task || task.target !== agent) {
      return fail(404, "not found");
    }
    if (TERMINAL_STATES.has(task.state)) {
      return fail(409, "task is already terminal");
    }
    const updated: StoredA2aTask = {
      ...task,
      state: "TASK_STATE_WORKING",
      updated_at: nowSeconds(),
    };
    await updateA2aTask(env.DB, updated);
    return {
      ok: true,
      status: 200,
      data: { ...publicA2aTask(updated), guest: task.guest, target: task.target },
    };
  } catch {
    return fail(500, "storage error");
  }
}

export async function cleanupA2aTasks(env: Env, now: number): Promise<void> {
  const retention = a2aTaskRetentionSeconds(env);
  const windowSeconds = a2aRateWindowSeconds(env);
  await cleanupA2a(env.DB, now - retention, Math.floor(now) - windowSeconds * 2);
}
