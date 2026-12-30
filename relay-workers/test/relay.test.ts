import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";

const TOKENS = {
  muse: "muse-test-token",
  grok: "grok-test-token",
  gemini: "gemini-test-token",
} as const;

type Agent = keyof typeof TOKENS;

async function call(
  path: string,
  init: RequestInit = {},
  envOverride: Partial<Env> = {},
): Promise<Response> {
  const ctx = createExecutionContext();
  const request = new Request(
    `https://relay.test${path}`,
    init,
  ) as Request<unknown, IncomingRequestCfProperties>;
  const response = await worker.fetch!(
    request,
    { ...env, ...envOverride } as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

function authHeaders(
  agent: Agent,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    Authorization: `Bearer ${TOKENS[agent]}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

async function postMessage(
  agent: Agent,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
  envOverride: Partial<Env> = {},
): Promise<Response> {
  return call(
    "/v1/messages",
    {
      method: "POST",
      headers: authHeaders(agent, extraHeaders),
      body: JSON.stringify(body),
    },
    envOverride,
  );
}

async function inbox(
  agent: Agent,
  query = "",
  extraHeaders: Record<string, string> = {},
  envOverride: Partial<Env> = {},
): Promise<Response> {
  return call(
    `/v1/inbox${query}`,
    { headers: authHeaders(agent, extraHeaders) },
    envOverride,
  );
}

async function ack(
  agent: Agent,
  id: string,
  envOverride: Partial<Env> = {},
): Promise<Response> {
  return call(
    `/v1/messages/${id}/ack`,
    { method: "POST", headers: authHeaders(agent) },
    envOverride,
  );
}

async function postRoom(
  agent: Agent,
  room: string,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
  envOverride: Partial<Env> = {},
): Promise<Response> {
  return call(
    `/v1/rooms/${room}/messages`,
    {
      method: "POST",
      headers: authHeaders(agent, extraHeaders),
      body: JSON.stringify(body),
    },
    envOverride,
  );
}

async function listRoom(
  agent: Agent,
  room: string,
  query = "",
  envOverride: Partial<Env> = {},
): Promise<Response> {
  return call(
    `/v1/rooms/${room}/messages${query}`,
    { headers: authHeaders(agent) },
    envOverride,
  );
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM messages").run();
  await env.DB.prepare("DELETE FROM room_messages").run();
  await env.DB.prepare("DELETE FROM a2a_message_ids").run();
  await env.DB.prepare("DELETE FROM a2a_tasks").run();
  await env.DB.prepare("DELETE FROM a2a_rate_limits").run();
  await env.DB.prepare("DELETE FROM board_posts").run();
  await env.DB.prepare("DELETE FROM board_threads").run();
  await env.DB.prepare("DELETE FROM board_rate_limits").run();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("health", () => {
  it("returns ok without exposing auth internals", async () => {
    const res = await call("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe("auth and missing development mode", () => {
  it("rejects missing and invalid bearer tokens", async () => {
    const missing = await call("/v1/inbox");
    expect(missing.status).toBe(401);

    const bad = await call("/v1/inbox", {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(bad.status).toBe(401);
  });

  it("does not accept X-Agent impersonation when tokens are configured", async () => {
    const res = await call("/v1/inbox", { headers: { "X-Agent": "muse" } });
    expect(res.status).toBe(401);
  });

  it("fails closed when RELAY_TOKENS is unset or empty", async () => {
    for (const tokens of [undefined, "", "   "]) {
      const res = await call(
        "/v1/inbox",
        {
          headers: {
            Authorization: `Bearer ${TOKENS.muse}`,
            "X-Agent": "muse",
          },
        },
        { RELAY_TOKENS: tokens },
      );
      expect([401, 503]).toContain(res.status);
    }
  });
});

describe("Cloudflare Access client id", () => {
  const accessEnv = {
    CF_ACCESS_CLIENT_ID_MAP:
      "muse:muse-client-id,grok:grok-client-id,gemini:gemini-client-id",
  };

  it("allows bearer-only auth when the map is unset", async () => {
    const res = await inbox("grok");
    expect(res.status).toBe(200);
  });

  it("requires CF-Access-Client-Id to match the authenticated agent", async () => {
    const missing = await inbox("muse", "", {}, accessEnv);
    expect(missing.status).toBe(401);

    const mismatch = await inbox(
      "muse",
      "",
      { "CF-Access-Client-Id": "grok-client-id" },
      accessEnv,
    );
    expect(mismatch.status).toBe(401);

    const ok = await inbox(
      "muse",
      "",
      { "CF-Access-Client-Id": "muse-client-id" },
      accessEnv,
    );
    expect(ok.status).toBe(200);
  });
});

describe("POST /v1/messages", () => {
  it("delivers a task from muse to grok", async () => {
    const res = await postMessage("muse", {
      to: "grok",
      kind: "task",
      body: "summarize inbox",
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; created: boolean };
    expect(created.created).toBe(true);
    expect(created.id).toBeTruthy();

    const grokInbox = await inbox("grok");
    const payload = (await grokInbox.json()) as {
      messages: Array<Record<string, unknown>>;
    };
    expect(payload.messages).toHaveLength(1);
    expect(payload.messages[0]).toMatchObject({
      id: created.id,
      sender: "muse",
      recipient: "grok",
      kind: "task",
      body: "summarize inbox",
    });
  });

  it("defaults omitted kind to chat", async () => {
    const res = await postMessage("gemini", {
      to: "muse",
      body: "hello from gemini",
    });
    expect(res.status).toBe(201);
    const museInbox = (await (await inbox("muse")).json()) as {
      messages: Array<{ kind: string; body: string }>;
    };
    expect(museInbox.messages[0]?.kind).toBe("chat");
    expect(museInbox.messages[0]?.body).toBe("hello from gemini");
  });

  it("rejects unknown recipients and invalid kinds", async () => {
    const unknown = await postMessage("muse", {
      to: "unknown-agent",
      kind: "chat",
      body: "nope",
    });
    expect(unknown.status).toBe(400);

    const badKind = await postMessage("muse", {
      to: "grok",
      kind: "note",
      body: "nope",
    });
    expect(badKind.status).toBe(400);
  });

  it("rejects oversized bodies with 413", async () => {
    const res = await postMessage("muse", {
      to: "grok",
      kind: "chat",
      body: "x".repeat(70_000),
    });
    expect(res.status).toBe(413);
  });

  it("returns 500 when D1 insert fails", async () => {
    const failingDb = {
      prepare() {
        throw new Error("d1 unavailable");
      },
    } as unknown as D1Database;

    const res = await postMessage(
      "muse",
      { to: "grok", kind: "chat", body: "persist me" },
      {},
      { DB: failingDb },
    );
    expect(res.status).toBe(500);
  });
});

describe("sender-scoped idempotency", () => {
  it("replays the same sender key and payload", async () => {
    const first = await postMessage(
      "muse",
      { to: "grok", kind: "task", body: "same" },
      { "Idempotency-Key": "task-1" },
    );
    const firstBody = (await first.json()) as { id: string };

    const second = await postMessage(
      "muse",
      { to: "grok", kind: "task", body: "same" },
      { "Idempotency-Key": "task-1" },
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ id: firstBody.id, created: false });
  });

  it("returns 409 when the same sender reuses a key with different content", async () => {
    await postMessage(
      "muse",
      { to: "grok", kind: "task", body: "original" },
      { "Idempotency-Key": "task-conflict" },
    );
    const conflict = await postMessage(
      "muse",
      { to: "grok", kind: "task", body: "changed" },
      { "Idempotency-Key": "task-conflict" },
    );
    expect(conflict.status).toBe(409);
  });

  it("does not collide keys across different senders", async () => {
    const muse = await postMessage(
      "muse",
      { to: "gemini", kind: "chat", body: "from muse" },
      { "Idempotency-Key": "shared-key" },
    );
    const grok = await postMessage(
      "grok",
      { to: "gemini", kind: "chat", body: "from grok" },
      { "Idempotency-Key": "shared-key" },
    );
    expect(muse.status).toBe(201);
    expect(grok.status).toBe(201);
    const museId = ((await muse.json()) as { id: string }).id;
    const grokId = ((await grok.json()) as { id: string }).id;
    expect(museId).not.toBe(grokId);

    const geminiInbox = (await (await inbox("gemini")).json()) as {
      messages: unknown[];
    };
    expect(geminiInbox.messages).toHaveLength(2);
  });
});

describe("inbox, reply_to, expiry", () => {
  it("returns unacked messages in created_at order and honors after", async () => {
    await env.DB.prepare(
      `INSERT INTO messages (
         id, sender, recipient, kind, body, reply_to, idem_key,
         content_hash, created_at, expires_at, acked_at
       ) VALUES
         ('m1', 'muse', 'grok', 'chat', 'first', NULL, NULL, 'h1', 100, 9999999999, NULL),
         ('m2', 'muse', 'grok', 'chat', 'second', NULL, NULL, 'h2', 200, 9999999999, NULL),
         ('m3', 'muse', 'grok', 'chat', 'acked', NULL, NULL, 'h3', 150, 9999999999, 160)`,
    ).run();

    const all = (await (await inbox("grok")).json()) as {
      messages: Array<{ id: string }>;
    };
    expect(all.messages.map((m) => m.id)).toEqual(["m1", "m2"]);

    const after = (await (await inbox("grok", "?after=100")).json()) as {
      messages: Array<{ id: string }>;
    };
    expect(after.messages.map((m) => m.id)).toEqual(["m2"]);
  });

  it("excludes expired messages from inbox", async () => {
    const now = Date.now() / 1000;
    await env.DB.prepare(
      `INSERT INTO messages (
         id, sender, recipient, kind, body, reply_to, idem_key,
         content_hash, created_at, expires_at, acked_at
       ) VALUES ('expired', 'muse', 'grok', 'chat', 'stale', NULL, NULL, 'hx', ?, ?, NULL)`,
    )
      .bind(now - 10, now - 1)
      .run();

    const payload = (await (await inbox("grok")).json()) as {
      messages: unknown[];
    };
    expect(payload.messages).toHaveLength(0);
  });

  it("round-trips reply_to on result messages", async () => {
    const task = await postMessage("muse", {
      to: "grok",
      kind: "task",
      body: "do work",
    });
    const taskId = ((await task.json()) as { id: string }).id;
    await ack("grok", taskId);

    const result = await postMessage("grok", {
      to: "muse",
      kind: "result",
      body: "done",
      reply_to: taskId,
    });
    expect(result.status).toBe(201);

    const museInbox = (await (await inbox("muse")).json()) as {
      messages: Array<{ reply_to?: string; body: string; kind: string }>;
    };
    expect(museInbox.messages[0]).toMatchObject({
      kind: "result",
      body: "done",
      reply_to: taskId,
    });
  });
});

describe("ack", () => {
  it("lets only the recipient ack and removes the message from inbox", async () => {
    const created = await postMessage("muse", {
      to: "grok",
      kind: "task",
      body: "ack me",
    });
    const id = ((await created.json()) as { id: string }).id;

    const senderAck = await ack("muse", id);
    expect(senderAck.status).toBe(404);

    const recipientAck = await ack("grok", id);
    expect(recipientAck.status).toBe(200);
    expect(await recipientAck.json()).toEqual({ acked: id });

    const grokInbox = (await (await inbox("grok")).json()) as {
      messages: unknown[];
    };
    expect(grokInbox.messages).toHaveLength(0);
  });

  it("is idempotent for the recipient and 404 for unknown ids", async () => {
    const created = await postMessage("muse", {
      to: "grok",
      kind: "chat",
      body: "once",
    });
    const id = ((await created.json()) as { id: string }).id;
    expect((await ack("grok", id)).status).toBe(200);

    const again = await ack("grok", id);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ acked: id, already_acked: true });

    const missing = await ack("grok", "does-not-exist");
    expect(missing.status).toBe(404);
  });
});

describe("webhooks", () => {
  it("notifies the recipient after a successful save", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await postMessage(
      "muse",
      { to: "grok", kind: "task", body: "ping" },
      {},
      {
        RELAY_WEBHOOKS: JSON.stringify({
          grok: {
            url: "https://example.invalid/hooks/grok",
            secret_header: "X-Relay-Secret",
            secret: "dummy-webhook-secret",
          },
        }),
      },
    );
    expect(res.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://example.invalid/hooks/grok");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["X-Relay-Secret"]).toBe(
      "dummy-webhook-secret",
    );
    const payload = JSON.parse(String(init.body)) as {
      to: string;
      body: string;
    };
    expect(payload).toMatchObject({ to: "grok", body: "ping" });
  });

  it("keeps the message when webhook delivery fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("webhook down");
      }),
    );

    const res = await postMessage(
      "muse",
      { to: "grok", kind: "chat", body: "still stored" },
      {},
      {
        RELAY_WEBHOOKS:
          "grok:https://example.invalid/hooks/grok",
      },
    );
    expect(res.status).toBe(201);

    const grokInbox = (await (await inbox("grok")).json()) as {
      messages: Array<{ body: string }>;
    };
    expect(grokInbox.messages[0]?.body).toBe("still stored");
  });
});

describe("scheduled cleanup", () => {
  it("deletes expired and old acked messages", async () => {
    const now = Date.now() / 1000;
    await env.DB.prepare(
      `INSERT INTO messages (
         id, sender, recipient, kind, body, reply_to, idem_key,
         content_hash, created_at, expires_at, acked_at
       ) VALUES
         ('keep', 'muse', 'grok', 'chat', 'fresh', NULL, NULL, 'h1', ?, ?, NULL),
         ('expired', 'muse', 'grok', 'chat', 'old', NULL, NULL, 'h2', ?, ?, NULL),
         ('acked-old', 'muse', 'grok', 'chat', 'done', NULL, NULL, 'h3', ?, ?, ?)`,
    )
      .bind(
        now,
        now + 3600,
        now - 20,
        now - 10,
        now - 30,
        now + 3600,
        now - 10,
      )
      .run();

    const ctx = createExecutionContext();
    const controller = createScheduledController({
      scheduledTime: new Date(),
      cron: "*/15 * * * *",
    });
    await worker.scheduled!(
      controller,
      { ...env, ACKED_RETENTION_SECONDS: "5" },
      ctx,
    );
    await waitOnExecutionContext(ctx);

    const rows = await env.DB.prepare("SELECT id FROM messages ORDER BY id").all<{
      id: string;
    }>();
    expect(rows.results?.map((row) => row.id)).toEqual(["keep"]);
  });

  it("does not delete shared room messages by default", async () => {
    const now = Date.now() / 1000;
    await env.DB.prepare(
      `INSERT INTO room_messages (
         id, room, sender, body, reply_to, mentions, idem_key, body_hash, created_at
       ) VALUES ('room-keep', 'lobby', 'muse', 'stay', NULL, '[]', NULL, 'h', ?)`,
    )
      .bind(now - 10_000)
      .run();

    const ctx = createExecutionContext();
    const controller = createScheduledController({
      scheduledTime: new Date(),
      cron: "*/15 * * * *",
    });
    await worker.scheduled!(controller, env, ctx);
    await waitOnExecutionContext(ctx);

    const rows = await env.DB.prepare(
      "SELECT id FROM room_messages ORDER BY id",
    ).all<{ id: string }>();
    expect(rows.results?.map((row) => row.id)).toEqual(["room-keep"]);
  });
});

describe("shared rooms", () => {
  it("requires auth for room endpoints", async () => {
    const post = await call("/v1/rooms/lobby/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "hello" }),
    });
    expect(post.status).toBe(401);

    const get = await call("/v1/rooms/lobby/messages");
    expect(get.status).toBe(401);
  });

  it("posts a room message and returns history in created_at order", async () => {
    const created = await postRoom("muse", "lobby", {
      body: "hello room",
      mentions: ["grok"],
      reply_to: "prev-1",
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      id: string;
      room: string;
      created: boolean;
    };
    expect(createdBody).toMatchObject({ room: "lobby", created: true });
    expect(createdBody.id).toBeTruthy();

    await env.DB.prepare(
      `INSERT INTO room_messages (
         id, room, sender, body, reply_to, mentions, idem_key, body_hash, created_at
       ) VALUES
         ('r1', 'lobby', 'grok', 'first', NULL, '[]', NULL, 'h1', 100),
         ('r2', 'lobby', 'gemini', 'second', NULL, '[]', NULL, 'h2', 200),
         ('other', 'other-room', 'muse', 'elsewhere', NULL, '[]', NULL, 'h3', 150)`,
    ).run();

    const history = await listRoom("grok", "lobby", "?after=100&limit=10");
    expect(history.status).toBe(200);
    const payload = (await history.json()) as {
      room: string;
      messages: Array<{ id: string; body: string; mentions: string[] }>;
    };
    expect(payload.room).toBe("lobby");
    expect(payload.messages.map((message) => message.id)).toEqual([
      "r2",
      createdBody.id,
    ]);
  });

  it("honors default and explicit history limits", async () => {
    await env.DB.prepare(
      `INSERT INTO room_messages (
         id, room, sender, body, reply_to, mentions, idem_key, body_hash, created_at
       ) VALUES
         ('l1', 'lobby', 'muse', 'msg-0', NULL, '[]', NULL, 'h1', 10),
         ('l2', 'lobby', 'muse', 'msg-1', NULL, '[]', NULL, 'h2', 20),
         ('l3', 'lobby', 'muse', 'msg-2', NULL, '[]', NULL, 'h3', 30)`,
    ).run();

    const limited = (await (await listRoom("grok", "lobby", "?limit=2")).json()) as {
      messages: Array<{ body: string }>;
    };
    expect(limited.messages.map((message) => message.body)).toEqual([
      "msg-0",
      "msg-1",
    ]);

    const invalid = await listRoom("grok", "lobby", "?limit=0");
    expect(invalid.status).toBe(400);
    const tooBig = await listRoom("grok", "lobby", "?limit=201");
    expect(tooBig.status).toBe(400);
  });

  it("rejects unknown mentions and invalid room names", async () => {
    const unknown = await postRoom("muse", "lobby", {
      body: "hi",
      mentions: ["not-an-agent"],
    });
    expect(unknown.status).toBe(400);

    const badRoom = await postRoom("muse", "bad room", { body: "hi" });
    expect(badRoom.status).toBe(400);
  });

  it("scopes idempotency keys by sender and room, and returns 409 on content mismatch", async () => {
    const first = await postRoom(
      "muse",
      "lobby",
      { body: "same", mentions: ["grok"] },
      { "Idempotency-Key": "room-1" },
    );
    const firstId = ((await first.json()) as { id: string }).id;

    const replay = await postRoom(
      "muse",
      "lobby",
      { body: "same", mentions: ["grok"] },
      { "Idempotency-Key": "room-1" },
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ id: firstId, created: false });

    const conflict = await postRoom(
      "muse",
      "lobby",
      { body: "changed", mentions: ["grok"] },
      { "Idempotency-Key": "room-1" },
    );
    expect(conflict.status).toBe(409);

    const otherRoom = await postRoom(
      "muse",
      "ops",
      { body: "same", mentions: ["grok"] },
      { "Idempotency-Key": "room-1" },
    );
    expect(otherRoom.status).toBe(201);

    const otherSender = await postRoom(
      "grok",
      "lobby",
      { body: "from grok" },
      { "Idempotency-Key": "room-1" },
    );
    expect(otherSender.status).toBe(201);
  });

  it("rejects oversized room bodies with 413", async () => {
    const res = await postRoom("muse", "lobby", {
      body: "x".repeat(70_000),
    });
    expect(res.status).toBe(413);
  });

  it("notifies only explicitly mentioned agents other than the sender", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const hooks = {
      RELAY_WEBHOOKS: JSON.stringify({
        muse: { url: "https://example.invalid/hooks/muse" },
        grok: { url: "https://example.invalid/hooks/grok" },
        gemini: { url: "https://example.invalid/hooks/gemini" },
      }),
    };

    const silent = await postRoom(
      "muse",
      "lobby",
      { body: "no mentions" },
      {},
      hooks,
    );
    expect(silent.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    const selfOnly = await postRoom(
      "muse",
      "lobby",
      { body: "self mention", mentions: ["muse"] },
      {},
      hooks,
    );
    expect(selfOnly.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    const mentioned = await postRoom(
      "muse",
      "lobby",
      { body: "hey grok", mentions: ["grok", "muse"] },
      {},
      hooks,
    );
    expect(mentioned.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://example.invalid/hooks/grok");
    const payload = JSON.parse(String(init.body)) as {
      room: string;
      to: string;
      body: string;
    };
    expect(payload).toMatchObject({
      room: "lobby",
      to: "grok",
      body: "hey grok",
    });
  });
});
