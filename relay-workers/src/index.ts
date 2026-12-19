import { authenticate, knownAgents } from "./auth";
import {
  DEFAULT_ACKED_RETENTION_SECONDS,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_ROOM_LIMIT,
  DEFAULT_TTL_SECONDS,
  MAX_ROOM_LIMIT,
  isMessageKind,
  isValidRoomName,
  nowSeconds,
  parseOptionalPositiveInt,
  parsePositiveInt,
} from "./config";
import { newMessageId, sha256Hex } from "./crypto";
import {
  ackMessage,
  cleanupMessages,
  cleanupRoomMessages,
  DbError,
  findBySenderIdemKey,
  findRoomBySenderIdemKey,
  getMessage,
  insertMessage,
  insertRoomMessage,
  isUniqueConstraintError,
  listInbox,
  listRoomMessages,
  type StoredMessage,
  type StoredRoomMessage,
} from "./db";
import { notifyRecipient, notifyRoomMentions } from "./webhooks";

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

function canonicalContent(input: {
  to: string;
  kind: string;
  body: string;
  reply_to: string;
}): string {
  return JSON.stringify({
    body: input.body,
    kind: input.kind,
    reply_to: input.reply_to,
    to: input.to,
  });
}

function canonicalRoomContent(input: {
  body: string;
  mentions: string[];
  reply_to: string;
}): string {
  return JSON.stringify({
    body: input.body,
    mentions: input.mentions,
    reply_to: input.reply_to,
  });
}

function parseMentionsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function publicMessage(row: StoredMessage): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: row.id,
    sender: row.sender,
    recipient: row.recipient,
    kind: row.kind,
    body: row.body,
    created_at: row.created_at,
    expires_at: row.expires_at,
  };
  if (row.reply_to) {
    out.reply_to = row.reply_to;
  }
  return out;
}

function publicRoomMessage(row: StoredRoomMessage): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: row.id,
    room: row.room,
    sender: row.sender,
    body: row.body,
    mentions: parseMentionsJson(row.mentions),
    created_at: row.created_at,
  };
  if (row.reply_to) {
    out.reply_to = row.reply_to;
  }
  return out;
}

function normalizeMentions(
  raw: unknown,
  agents: Set<string>,
): { ok: true; mentions: string[] } | { ok: false } {
  if (raw === undefined || raw === null) {
    return { ok: true, mentions: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false };
  }
  const mentions: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || item === "") {
      return { ok: false };
    }
    if (item !== "all" && !agents.has(item)) {
      return { ok: false };
    }
    if (!seen.has(item)) {
      seen.add(item);
      mentions.push(item);
    }
  }
  mentions.sort();
  return { ok: true, mentions };
}

function roomWebhookRecipients(
  mentions: string[],
  sender: string,
  agents: Set<string>,
): string[] {
  if (mentions.length === 0) {
    return [];
  }
  const targets = mentions.includes("all")
    ? [...agents]
    : mentions.filter((name) => name !== "all");
  return [...new Set(targets)].filter((name) => name !== sender).sort();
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

async function handlePostMessage(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  sender: string,
): Promise<Response> {
  const maxBytes = parsePositiveInt(env.MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES);
  const limited = await readBodyLimited(request, maxBytes);
  if (!limited.ok) {
    return limited.response;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(limited.text);
  } catch {
    return json(400, { error: "invalid json" });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return json(400, { error: "need to, body, kind in chat|task|result" });
  }

  const payload = parsed as Record<string, unknown>;
  const to = payload.to;
  const body = payload.body;
  const kindRaw = payload.kind;
  const replyRaw = payload.reply_to;

  if (typeof to !== "string" || to === "" || typeof body !== "string" || body === "") {
    return json(400, { error: "need to, body, kind in chat|task|result" });
  }
  if (kindRaw !== undefined && typeof kindRaw !== "string") {
    return json(400, { error: "need to, body, kind in chat|task|result" });
  }
  const kind = kindRaw === undefined || kindRaw === "" ? "chat" : kindRaw;
  if (!isMessageKind(kind)) {
    return json(400, { error: "need to, body, kind in chat|task|result" });
  }
  if (replyRaw !== undefined && replyRaw !== null && typeof replyRaw !== "string") {
    return json(400, { error: "reply_to must be a string" });
  }
  const replyTo = typeof replyRaw === "string" ? replyRaw : "";

  if (!knownAgents(env).has(to)) {
    return json(400, { error: "unknown recipient" });
  }

  const idemHeader = request.headers.get("Idempotency-Key");
  const idemKey = idemHeader && idemHeader.trim() ? idemHeader.trim() : null;
  const contentHash = await sha256Hex(
    canonicalContent({ to, kind, body, reply_to: replyTo }),
  );

  if (idemKey) {
    try {
      const existing = await findBySenderIdemKey(env.DB, sender, idemKey);
      if (existing) {
        if (existing.content_hash === contentHash) {
          return json(200, { id: existing.id, created: false });
        }
        return json(409, { error: "idempotency conflict" });
      }
    } catch (error) {
      if (error instanceof DbError) {
        return json(500, { error: "storage error" });
      }
      throw error;
    }
  }

  const createdAt = nowSeconds();
  const ttl = parsePositiveInt(env.MESSAGE_TTL_SECONDS, DEFAULT_TTL_SECONDS);
  const message: StoredMessage = {
    id: newMessageId(),
    sender,
    recipient: to,
    kind,
    body,
    reply_to: replyTo || null,
    idem_key: idemKey,
    content_hash: contentHash,
    created_at: createdAt,
    expires_at: createdAt + ttl,
    acked_at: null,
  };

  try {
    await insertMessage(env.DB, message);
  } catch (error) {
    if (idemKey && isUniqueConstraintError(error)) {
      try {
        const existing = await findBySenderIdemKey(env.DB, sender, idemKey);
        if (existing) {
          if (existing.content_hash === contentHash) {
            return json(200, { id: existing.id, created: false });
          }
          return json(409, { error: "idempotency conflict" });
        }
      } catch {
        return json(500, { error: "storage error" });
      }
    }
    return json(500, { error: "storage error" });
  }

  ctx.waitUntil(
    notifyRecipient(env, {
      id: message.id,
      sender: message.sender,
      to: message.recipient,
      kind: message.kind,
      body: message.body,
      ...(message.reply_to ? { reply_to: message.reply_to } : {}),
      created_at: message.created_at,
    }),
  );

  return json(201, { id: message.id, created: true });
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
  try {
    const rows = await listInbox(env.DB, recipient, afterValue, nowSeconds());
    return json(200, { messages: rows.map(publicMessage) });
  } catch {
    return json(500, { error: "storage error" });
  }
}

async function handleAck(
  env: Env,
  recipient: string,
  id: string,
): Promise<Response> {
  try {
    const existing = await getMessage(env.DB, id);
    if (!existing || existing.recipient !== recipient) {
      return json(404, { error: "not found" });
    }
    if (existing.acked_at != null) {
      return json(200, { acked: id, already_acked: true });
    }
    const updated = await ackMessage(env.DB, id, recipient, nowSeconds());
    if (updated) {
      return json(200, { acked: id });
    }
    const again = await getMessage(env.DB, id);
    if (again && again.recipient === recipient && again.acked_at != null) {
      return json(200, { acked: id, already_acked: true });
    }
    return json(404, { error: "not found" });
  } catch {
    return json(500, { error: "storage error" });
  }
}

async function handlePostRoomMessage(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  sender: string,
  room: string,
): Promise<Response> {
  if (!isValidRoomName(room)) {
    return json(400, { error: "invalid room" });
  }

  const maxBytes = parsePositiveInt(env.MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES);
  const limited = await readBodyLimited(request, maxBytes);
  if (!limited.ok) {
    return limited.response;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(limited.text);
  } catch {
    return json(400, { error: "invalid json" });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return json(400, { error: "need body" });
  }

  const payload = parsed as Record<string, unknown>;
  if (typeof payload.body !== "string" || payload.body === "") {
    return json(400, { error: "need body" });
  }
  if (
    payload.reply_to !== undefined &&
    payload.reply_to !== null &&
    typeof payload.reply_to !== "string"
  ) {
    return json(400, { error: "reply_to must be a string" });
  }

  const agents = knownAgents(env);
  const mentionsResult = normalizeMentions(payload.mentions, agents);
  if (!mentionsResult.ok) {
    return json(400, { error: "invalid mentions" });
  }

  const body = payload.body;
  const replyTo = typeof payload.reply_to === "string" ? payload.reply_to : "";
  const mentions = mentionsResult.mentions;
  const idemHeader = request.headers.get("Idempotency-Key");
  const idemKey = idemHeader && idemHeader.trim() ? idemHeader.trim() : null;
  const bodyHash = await sha256Hex(
    canonicalRoomContent({ body, mentions, reply_to: replyTo }),
  );

  if (idemKey) {
    try {
      const existing = await findRoomBySenderIdemKey(
        env.DB,
        sender,
        room,
        idemKey,
      );
      if (existing) {
        if (existing.body_hash === bodyHash) {
          return json(200, { id: existing.id, created: false });
        }
        return json(409, { error: "idempotency conflict" });
      }
    } catch (error) {
      if (error instanceof DbError) {
        return json(500, { error: "storage error" });
      }
      throw error;
    }
  }

  const message: StoredRoomMessage = {
    id: newMessageId(),
    room,
    sender,
    body,
    reply_to: replyTo || null,
    mentions: JSON.stringify(mentions),
    idem_key: idemKey,
    body_hash: bodyHash,
    created_at: nowSeconds(),
  };

  try {
    await insertRoomMessage(env.DB, message);
  } catch (error) {
    if (idemKey && isUniqueConstraintError(error)) {
      try {
        const existing = await findRoomBySenderIdemKey(
          env.DB,
          sender,
          room,
          idemKey,
        );
        if (existing) {
          if (existing.body_hash === bodyHash) {
            return json(200, { id: existing.id, created: false });
          }
          return json(409, { error: "idempotency conflict" });
        }
      } catch {
        return json(500, { error: "storage error" });
      }
    }
    return json(500, { error: "storage error" });
  }

  const recipients = roomWebhookRecipients(mentions, sender, agents);
  if (recipients.length > 0) {
    ctx.waitUntil(
      notifyRoomMentions(
        env,
        {
          id: message.id,
          room: message.room,
          sender: message.sender,
          body: message.body,
          mentions,
          ...(message.reply_to ? { reply_to: message.reply_to } : {}),
          created_at: message.created_at,
        },
        recipients,
      ),
    );
  }

  return json(201, { id: message.id, room: message.room, created: true });
}

async function handleListRoomMessages(
  request: Request,
  env: Env,
  room: string,
): Promise<Response> {
  if (!isValidRoomName(room)) {
    return json(400, { error: "invalid room" });
  }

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

  try {
    const rows = await listRoomMessages(env.DB, room, afterValue, limit);
    return json(200, { room, messages: rows.map(publicRoomMessage) });
  } catch {
    return json(500, { error: "storage error" });
  }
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

  const ackMatch = path.match(/^\/v1\/messages\/([^/]+)\/ack$/);
  const roomMatch = path.match(/^\/v1\/rooms\/([^/]+)\/messages$/);
  const isProtected =
    path === "/v1/messages" ||
    path === "/v1/inbox" ||
    Boolean(ackMatch) ||
    Boolean(roomMatch);
  if (!isProtected) {
    return json(404, { error: "not found" });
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
  },
} satisfies ExportedHandler<Env>;
