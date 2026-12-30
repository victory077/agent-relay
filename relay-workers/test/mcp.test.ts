import { env } from "cloudflare:workers";
import {
  createExecutionContext,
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

async function mcp(
  agent: Agent | null,
  body: unknown,
  envOverride: Partial<Env> = {},
): Promise<Response> {
  return call(
    "/mcp",
    {
      method: "POST",
      headers: agent
        ? authHeaders(agent)
        : { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    envOverride,
  );
}

async function rpc(
  agent: Agent,
  method: string,
  params?: unknown,
  id: string | number = 1,
  envOverride: Partial<Env> = {},
): Promise<Record<string, unknown>> {
  const res = await mcp(
    agent,
    { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) },
    envOverride,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

function parseTool(result: Record<string, unknown>): {
  isError: boolean;
  payload: Record<string, unknown>;
} {
  const content = result.content as Array<{ type: string; text: string }>;
  return {
    isError: result.isError === true,
    payload: JSON.parse(content[0]!.text) as Record<string, unknown>,
  };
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

describe("MCP transport and auth", () => {
  it("rejects unauthenticated POST /mcp", async () => {
    const res = await mcp(null, {
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
    });
    expect(res.status).toBe(401);
  });

  it("returns 405 Allow: POST for GET /mcp", async () => {
    const res = await call("/mcp", {
      method: "GET",
      headers: authHeaders("muse"),
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });
});

describe("MCP JSON-RPC methods", () => {
  it("initializes and echoes a supported protocol version", async () => {
    const echoed = await rpc("muse", "initialize", {
      protocolVersion: "2024-11-05",
    });
    expect(echoed.result).toEqual({
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "agent-relay", version: "1.0.0" },
    });

    const fallback = await rpc("muse", "initialize", {
      protocolVersion: "1999-01-01",
    });
    expect((fallback.result as { protocolVersion: string }).protocolVersion).toBe(
      "2025-03-26",
    );
  });

  it("accepts notifications/initialized with 202", async () => {
    const res = await mcp("muse", {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  it("responds to ping and lists the relay tools", async () => {
    const ping = await rpc("grok", "ping");
    expect(ping.result).toEqual({});

    const listed = await rpc("grok", "tools/list");
    const tools = (listed.result as { tools: Array<{ name: string; inputSchema: { additionalProperties: boolean } }> }).tools;
    expect(tools.map((tool) => tool.name)).toEqual([
      "relay_send",
      "relay_poll",
      "relay_ack",
      "relay_room_post",
      "relay_room_read",
      "relay_a2a_list",
      "relay_a2a_get",
      "relay_a2a_working",
      "relay_a2a_complete",
      "relay_a2a_fail",
      "relay_a2a_input_required",
      "board_list",
      "board_thread_create",
      "board_thread_list",
      "board_thread_read",
      "board_thread_reply",
      "board_thread_status",
      "board_search",
    ]);
    expect(tools.every((tool) => tool.inputSchema.additionalProperties === false)).toBe(
      true,
    );
  });

  it("returns standard JSON-RPC errors", async () => {
    const parse = await mcp("muse", "{");
    expect(await parse.json()).toMatchObject({
      error: { code: -32700 },
    });

    const invalid = await mcp("muse", { method: "ping", id: 1 });
    expect(await invalid.json()).toMatchObject({
      error: { code: -32600 },
    });

    const missing = await rpc("muse", "nope");
    expect(missing.error).toMatchObject({ code: -32601 });
  });
});

describe("MCP tools", () => {
  it("sends, polls, and acks a 1:1 message", async () => {
    const sent = await rpc("muse", "tools/call", {
      name: "relay_send",
      arguments: { to: "grok", kind: "task", body: "summarize inbox" },
    });
    const created = parseTool(sent.result as Record<string, unknown>);
    expect(created.isError).toBe(false);
    expect(created.payload.created).toBe(true);

    const polled = await rpc("grok", "tools/call", {
      name: "relay_poll",
      arguments: { limit: 10 },
    });
    const inbox = parseTool(polled.result as Record<string, unknown>);
    expect(inbox.payload.messages).toHaveLength(1);
    expect((inbox.payload.messages as Array<{ body: string }>)[0]?.body).toBe(
      "summarize inbox",
    );

    const acked = await rpc("grok", "tools/call", {
      name: "relay_ack",
      arguments: { id: created.payload.id },
    });
    expect(parseTool(acked.result as Record<string, unknown>).payload).toEqual({
      acked: created.payload.id,
    });

    const again = await rpc("grok", "tools/call", {
      name: "relay_ack",
      arguments: { id: created.payload.id },
    });
    expect(parseTool(again.result as Record<string, unknown>).payload).toEqual({
      acked: created.payload.id,
      already_acked: true,
    });
  });

  it("replays idempotent sends and returns conflict on content mismatch", async () => {
    const first = parseTool(
      (
        await rpc("muse", "tools/call", {
          name: "relay_send",
          arguments: {
            to: "grok",
            body: "same",
            idempotency_key: "mcp-1",
          },
        })
      ).result as Record<string, unknown>,
    );
    const replay = parseTool(
      (
        await rpc("muse", "tools/call", {
          name: "relay_send",
          arguments: {
            to: "grok",
            body: "same",
            idempotency_key: "mcp-1",
          },
        })
      ).result as Record<string, unknown>,
    );
    expect(replay.payload).toEqual({ id: first.payload.id, created: false });

    const conflict = parseTool(
      (
        await rpc("muse", "tools/call", {
          name: "relay_send",
          arguments: {
            to: "grok",
            body: "changed",
            idempotency_key: "mcp-1",
          },
        })
      ).result as Record<string, unknown>,
    );
    expect(conflict.isError).toBe(true);
    expect(conflict.payload.status).toBe(409);
  });

  it("rejects unknown recipients, oversized bodies, and cross-agent acks", async () => {
    const unknown = parseTool(
      (
        await rpc("muse", "tools/call", {
          name: "relay_send",
          arguments: { to: "nobody", body: "hi" },
        })
      ).result as Record<string, unknown>,
    );
    expect(unknown.isError).toBe(true);
    expect(unknown.payload.error).toBe("unknown recipient");

    const oversized = parseTool(
      (
        await rpc("muse", "tools/call", {
          name: "relay_send",
          arguments: { to: "grok", body: "x".repeat(70_000) },
        })
      ).result as Record<string, unknown>,
    );
    expect(oversized.isError).toBe(true);
    expect(oversized.payload.status).toBe(413);

    const sent = parseTool(
      (
        await rpc("muse", "tools/call", {
          name: "relay_send",
          arguments: { to: "grok", body: "private" },
        })
      ).result as Record<string, unknown>,
    );
    const stolen = parseTool(
      (
        await rpc("gemini", "tools/call", {
          name: "relay_ack",
          arguments: { id: sent.payload.id },
        })
      ).result as Record<string, unknown>,
    );
    expect(stolen.isError).toBe(true);
    expect(stolen.payload.status).toBe(404);
  });

  it("posts and reads shared rooms, honoring since_id and mention-only webhooks", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const hooks = {
      RELAY_WEBHOOKS: JSON.stringify({
        muse: { url: "https://example.invalid/hooks/muse" },
        grok: { url: "https://example.invalid/hooks/grok" },
        gemini: { url: "https://example.invalid/hooks/gemini" },
      }),
    };

    const silent = parseTool(
      (
        await rpc(
          "muse",
          "tools/call",
          {
            name: "relay_room_post",
            arguments: { room: "lobby", body: "no mentions" },
          },
          1,
          hooks,
        )
      ).result as Record<string, unknown>,
    );
    expect(silent.isError).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    const mentioned = parseTool(
      (
        await rpc(
          "muse",
          "tools/call",
          {
            name: "relay_room_post",
            arguments: {
              room: "lobby",
              body: "hey grok",
              mentions: ["grok", "muse"],
              idempotency_key: "room-mcp-1",
            },
          },
          2,
          hooks,
        )
      ).result as Record<string, unknown>,
    );
    expect(mentioned.payload.created).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstCall = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(firstCall[0]).toBe("https://example.invalid/hooks/grok");

    const replay = parseTool(
      (
        await rpc(
          "muse",
          "tools/call",
          {
            name: "relay_room_post",
            arguments: {
              room: "lobby",
              body: "hey grok",
              mentions: ["grok", "muse"],
              idempotency_key: "room-mcp-1",
            },
          },
          3,
          hooks,
        )
      ).result as Record<string, unknown>,
    );
    expect(replay.payload).toMatchObject({
      id: mentioned.payload.id,
      created: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const history = parseTool(
      (
        await rpc("grok", "tools/call", {
          name: "relay_room_read",
          arguments: { room: "lobby", since_id: silent.payload.id, limit: 10 },
        })
      ).result as Record<string, unknown>,
    );
    expect(history.payload.room).toBe("lobby");
    expect(
      (history.payload.messages as Array<{ id: string }>).map((row) => row.id),
    ).toEqual([mentioned.payload.id]);
  });
});
