import { authenticate, knownAgents } from "./auth";
import {
  DEFAULT_ACKED_RETENTION_SECONDS,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_TTL_SECONDS,
  isMessageKind,
  nowSeconds,
  parsePositiveInt,
} from "./config";
import { newMessageId, sha256Hex } from "./crypto";
import {
  ackMessage,
  cleanupMessages,
  DbError,
  findBySenderIdemKey,
  getMessage,
  insertMessage,
  isUniqueConstraintError,
  listInbox,
  type StoredMessage,
} from "./db";
import { notifyRecipient } from "./webhooks";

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
  const isProtected =
    path === "/v1/messages" || path === "/v1/inbox" || Boolean(ackMatch);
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
  },
} satisfies ExportedHandler<Env>;
