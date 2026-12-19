import { knownAgents } from "./auth";
import {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_TTL_SECONDS,
  isMessageKind,
  isValidRoomName,
  nowSeconds,
  parsePositiveInt,
} from "./config";
import { newMessageId, sha256Hex } from "./crypto";
import {
  ackMessage,
  DbError,
  findBySenderIdemKey,
  findRoomBySenderIdemKey,
  getMessage,
  getRoomMessage,
  insertMessage,
  insertRoomMessage,
  isUniqueConstraintError,
  listInbox,
  listRoomMessages,
  listRoomMessagesAfterCursor,
  type StoredMessage,
  type StoredRoomMessage,
} from "./db";
import { notifyRecipient, notifyRoomMentions } from "./webhooks";

export type RelayFailure = {
  ok: false;
  status: number;
  error: string;
};

export type RelaySuccess<T> = {
  ok: true;
  status: number;
  data: T;
};

export type RelayResult<T> = RelaySuccess<T> | RelayFailure;

export type SendMessageInput = {
  to: unknown;
  body: unknown;
  kind?: unknown;
  reply_to?: unknown;
  idempotency_key?: unknown;
  ttl_seconds?: unknown;
};

export type RoomPostInput = {
  room: unknown;
  body: unknown;
  reply_to?: unknown;
  mentions?: unknown;
  idempotency_key?: unknown;
};

function fail(status: number, error: string): RelayFailure {
  return { ok: false, status, error };
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function maxBodyBytes(env: Env): number {
  return parsePositiveInt(env.MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES);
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

export function publicMessage(row: StoredMessage): Record<string, unknown> {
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

export function publicRoomMessage(
  row: StoredRoomMessage,
): Record<string, unknown> {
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

function normalizeIdemKey(raw: unknown): string | null | RelayFailure {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  if (typeof raw !== "string") {
    return fail(400, "idempotency_key must be a string");
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

function normalizeOptionalString(
  raw: unknown,
  field: string,
): string | RelayFailure {
  if (raw === undefined || raw === null) {
    return "";
  }
  if (typeof raw !== "string") {
    return fail(400, `${field} must be a string`);
  }
  return raw;
}

export async function sendDirectMessage(
  env: Env,
  ctx: ExecutionContext,
  sender: string,
  input: SendMessageInput,
): Promise<RelayResult<{ id: string; created: boolean }>> {
  const to = input.to;
  const body = input.body;
  if (typeof to !== "string" || to === "" || typeof body !== "string" || body === "") {
    return fail(400, "need to, body, kind in chat|task|result");
  }
  if (utf8Bytes(body) > maxBodyBytes(env)) {
    return fail(413, "payload too large");
  }
  if (input.kind !== undefined && typeof input.kind !== "string") {
    return fail(400, "need to, body, kind in chat|task|result");
  }
  const kind = input.kind === undefined || input.kind === "" ? "chat" : input.kind;
  if (!isMessageKind(kind)) {
    return fail(400, "need to, body, kind in chat|task|result");
  }
  const replyTo = normalizeOptionalString(input.reply_to, "reply_to");
  if (typeof replyTo !== "string") {
    return replyTo;
  }
  if (!knownAgents(env).has(to)) {
    return fail(400, "unknown recipient");
  }

  const idemKey = normalizeIdemKey(input.idempotency_key);
  if (idemKey && typeof idemKey !== "string") {
    return idemKey;
  }

  let ttl = parsePositiveInt(env.MESSAGE_TTL_SECONDS, DEFAULT_TTL_SECONDS);
  if (input.ttl_seconds !== undefined && input.ttl_seconds !== null) {
    if (
      typeof input.ttl_seconds !== "number" ||
      !Number.isInteger(input.ttl_seconds) ||
      input.ttl_seconds <= 0
    ) {
      return fail(400, "ttl_seconds must be a positive integer");
    }
    ttl = input.ttl_seconds;
  }

  const contentHash = await sha256Hex(
    canonicalContent({ to, kind, body, reply_to: replyTo }),
  );

  if (idemKey) {
    try {
      const existing = await findBySenderIdemKey(env.DB, sender, idemKey);
      if (existing) {
        if (existing.content_hash === contentHash) {
          return { ok: true, status: 200, data: { id: existing.id, created: false } };
        }
        return fail(409, "idempotency conflict");
      }
    } catch (error) {
      if (error instanceof DbError) {
        return fail(500, "storage error");
      }
      throw error;
    }
  }

  const createdAt = nowSeconds();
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
            return {
              ok: true,
              status: 200,
              data: { id: existing.id, created: false },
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

  return { ok: true, status: 201, data: { id: message.id, created: true } };
}

export async function pollInbox(
  env: Env,
  recipient: string,
  after = 0,
  limit?: number,
): Promise<RelayResult<{ messages: Record<string, unknown>[] }>> {
  try {
    const rows = await listInbox(env.DB, recipient, after, nowSeconds(), limit);
    return {
      ok: true,
      status: 200,
      data: { messages: rows.map(publicMessage) },
    };
  } catch {
    return fail(500, "storage error");
  }
}

export async function acknowledgeMessage(
  env: Env,
  recipient: string,
  id: unknown,
): Promise<RelayResult<{ acked: string; already_acked?: boolean }>> {
  if (typeof id !== "string" || id === "") {
    return fail(400, "need id");
  }
  try {
    const existing = await getMessage(env.DB, id);
    if (!existing || existing.recipient !== recipient) {
      return fail(404, "not found");
    }
    if (existing.acked_at != null) {
      return {
        ok: true,
        status: 200,
        data: { acked: id, already_acked: true },
      };
    }
    const updated = await ackMessage(env.DB, id, recipient, nowSeconds());
    if (updated) {
      return { ok: true, status: 200, data: { acked: id } };
    }
    const again = await getMessage(env.DB, id);
    if (again && again.recipient === recipient && again.acked_at != null) {
      return {
        ok: true,
        status: 200,
        data: { acked: id, already_acked: true },
      };
    }
    return fail(404, "not found");
  } catch {
    return fail(500, "storage error");
  }
}

export async function postRoomMessage(
  env: Env,
  ctx: ExecutionContext,
  sender: string,
  input: RoomPostInput,
): Promise<RelayResult<{ id: string; room: string; created: boolean }>> {
  if (typeof input.room !== "string" || !isValidRoomName(input.room)) {
    return fail(400, "invalid room");
  }
  if (typeof input.body !== "string" || input.body === "") {
    return fail(400, "need body");
  }
  if (utf8Bytes(input.body) > maxBodyBytes(env)) {
    return fail(413, "payload too large");
  }
  const replyTo = normalizeOptionalString(input.reply_to, "reply_to");
  if (typeof replyTo !== "string") {
    return replyTo;
  }

  const agents = knownAgents(env);
  const mentionsResult = normalizeMentions(input.mentions, agents);
  if (!mentionsResult.ok) {
    return fail(400, "invalid mentions");
  }

  const room = input.room;
  const body = input.body;
  const mentions = mentionsResult.mentions;
  const idemKey = normalizeIdemKey(input.idempotency_key);
  if (idemKey && typeof idemKey !== "string") {
    return idemKey;
  }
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
          return {
            ok: true,
            status: 200,
            data: { id: existing.id, room, created: false },
          };
        }
        return fail(409, "idempotency conflict");
      }
    } catch (error) {
      if (error instanceof DbError) {
        return fail(500, "storage error");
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
            return {
              ok: true,
              status: 200,
              data: { id: existing.id, room, created: false },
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

  return {
    ok: true,
    status: 201,
    data: { id: message.id, room: message.room, created: true },
  };
}

export async function readRoomMessages(
  env: Env,
  room: unknown,
  options: { after?: number; since_id?: unknown; limit: number },
): Promise<RelayResult<{ room: string; messages: Record<string, unknown>[] }>> {
  if (typeof room !== "string" || !isValidRoomName(room)) {
    return fail(400, "invalid room");
  }
  try {
    if (options.since_id !== undefined && options.since_id !== null && options.since_id !== "") {
      if (typeof options.since_id !== "string") {
        return fail(400, "since_id must be a string");
      }
      const cursor = await getRoomMessage(env.DB, options.since_id);
      if (!cursor || cursor.room !== room) {
        return fail(404, "not found");
      }
      const rows = await listRoomMessagesAfterCursor(
        env.DB,
        room,
        cursor.created_at,
        cursor.id,
        options.limit,
      );
      return {
        ok: true,
        status: 200,
        data: { room, messages: rows.map(publicRoomMessage) },
      };
    }

    const rows = await listRoomMessages(
      env.DB,
      room,
      options.after ?? 0,
      options.limit,
    );
    return {
      ok: true,
      status: 200,
      data: { room, messages: rows.map(publicRoomMessage) },
    };
  } catch {
    return fail(500, "storage error");
  }
}
