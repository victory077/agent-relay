import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAccessJwksCache } from "../src/access-jwt";
import { validateBoardConfig } from "../src/boards-config";
import boardsJson from "../boards.json";
import worker from "../src/index";

const TOKENS = {
  muse: "muse-test-token",
  grok: "grok-test-token",
  gemini: "gemini-test-token",
} as const;

const GUEST_ENV = {
  BOARD_GUEST_TOKENS: "father:father-board-token",
  BOARD_GUEST_ACCESS_MAP: "",
};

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
    { ...env, ...GUEST_ENV, ...envOverride } as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

function agentHeaders(
  agent: Agent,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    Authorization: `Bearer ${TOKENS[agent]}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

function guestHeaders(
  token = "father-board-token",
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

async function mcpCall(
  headers: Record<string, string>,
  name: string,
  args: Record<string, unknown> = {},
  envOverride: Partial<Env> = {},
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const res = await call(
    "/mcp",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    },
    envOverride,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  return {
    isError: body.result.isError === true,
    payload: JSON.parse(body.result.content[0]!.text) as Record<string, unknown>,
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
  resetAccessJwksCache();
});

describe("boards.json", () => {
  it("accepts the committed declarative config", () => {
    const result = validateBoardConfig(boardsJson);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.boards.map((board) => board.id)).toEqual([
        "private",
        "requests",
      ]);
      expect(
        result.config.boards.find((board) => board.id === "requests")
          ?.guest_visibility,
      ).toBe("own");
    }
  });

  it("rejects unknown kinds, guest members on private boards, and duplicate ids", () => {
    expect(
      validateBoardConfig({
        version: 1,
        boards: [
          {
            id: "private",
            kind: "private",
            title: "Private",
            members: [
              { id: "grok", role: "internal" },
              { id: "father", role: "guest" },
            ],
          },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateBoardConfig({
        version: 1,
        boards: [
          {
            id: "Bad Board",
            kind: "request",
            title: "Nope",
            members: [{ id: "grok", role: "internal" }],
          },
        ],
      }).ok,
    ).toBe(false);
  });
});

describe("board happy path", () => {
  it("lets grok and muse use the private board over REST and MCP", async () => {
    const created = await call("/v1/boards/private/threads", {
      method: "POST",
      headers: agentHeaders("grok"),
      body: JSON.stringify({ title: "sync", body: "need a review" }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { id: string };

    const listed = await call("/v1/boards/private/threads", {
      headers: agentHeaders("muse"),
    });
    expect(listed.status).toBe(200);
    expect(
      ((await listed.json()) as { threads: Array<{ id: string }> }).threads[0]
        ?.id,
    ).toBe(createdBody.id);

    const reply = await mcpCall(agentHeaders("muse"), "board_thread_reply", {
      board: "private",
      thread_id: createdBody.id,
      body: "looking now",
    });
    expect(reply.isError).toBe(false);

    const read = await mcpCall(agentHeaders("grok"), "board_thread_read", {
      board: "private",
      thread_id: createdBody.id,
    });
    expect(read.isError).toBe(false);
    expect((read.payload.posts as unknown[]).length).toBe(2);

    const search = await call("/v1/boards/search?q=review", {
      headers: agentHeaders("muse"),
    });
    expect(search.status).toBe(200);
    expect(
      ((await search.json()) as { threads: unknown[] }).threads,
    ).toHaveLength(1);
  });

  it("lets a guest open a request thread that grok handles", async () => {
    const created = await mcpCall(guestHeaders(), "board_thread_create", {
      board: "requests",
      title: "calendar",
      body: "please check Friday",
    });
    expect(created.isError).toBe(false);
    const threadId = created.payload.id as string;

    const grokList = await mcpCall(agentHeaders("grok"), "board_thread_list", {
      board: "requests",
      status: "open",
    });
    expect(grokList.isError).toBe(false);
    expect((grokList.payload.threads as Array<{ id: string }>)[0]?.id).toBe(
      threadId,
    );

    const working = await call(
      `/v1/boards/requests/threads/${threadId}/status`,
      {
        method: "POST",
        headers: agentHeaders("grok"),
        body: JSON.stringify({ status: "in_progress" }),
      },
    );
    expect(working.status).toBe(200);

    const reply = await call(`/v1/boards/requests/threads/${threadId}/replies`, {
      method: "POST",
      headers: agentHeaders("grok"),
      body: JSON.stringify({ body: "Friday is free" }),
    });
    expect(reply.status).toBe(201);

    const guestRead = await call(`/v1/boards/requests/threads/${threadId}`, {
      headers: guestHeaders(),
    });
    expect(guestRead.status).toBe(200);
    const guestBody = (await guestRead.json()) as {
      thread: { status: string };
      posts: unknown[];
    };
    expect(guestBody.thread.status).toBe("in_progress");
    expect(guestBody.posts).toHaveLength(2);

    const closed = await call(
      `/v1/boards/requests/threads/${threadId}/status`,
      {
        method: "POST",
        headers: guestHeaders(),
        body: JSON.stringify({ status: "done" }),
      },
    );
    expect(closed.status).toBe(200);
  });
});

describe("board isolation and auth", () => {
  it("hides boards and threads the caller does not belong to", async () => {
    const fatherThread = await call("/v1/boards/requests/threads", {
      method: "POST",
      headers: guestHeaders(),
      body: JSON.stringify({ title: "father only", body: "secret request" }),
    });
    const fatherId = ((await fatherThread.json()) as { id: string }).id;

    const grokThread = await call("/v1/boards/requests/threads", {
      method: "POST",
      headers: agentHeaders("grok"),
      body: JSON.stringify({ title: "internal note", body: "other request" }),
    });
    const grokId = ((await grokThread.json()) as { id: string }).id;

    const fatherBoards = await call("/v1/boards", { headers: guestHeaders() });
    expect(
      ((await fatherBoards.json()) as { boards: Array<{ id: string }> }).boards.map(
        (board) => board.id,
      ),
    ).toEqual(["requests"]);

    const fatherSeesGrok = await call(
      `/v1/boards/requests/threads/${grokId}`,
      { headers: guestHeaders() },
    );
    expect(fatherSeesGrok.status).toBe(404);

    const fatherList = await call("/v1/boards/requests/threads", {
      headers: guestHeaders(),
    });
    expect(
      ((await fatherList.json()) as { threads: Array<{ id: string }> }).threads.map(
        (thread) => thread.id,
      ),
    ).toEqual([fatherId]);

    const fatherSearch = await call("/v1/boards/search?q=request", {
      headers: guestHeaders(),
    });
    const fatherHits = (
      (await fatherSearch.json()) as { threads: Array<{ id: string }> }
    ).threads.map((thread) => thread.id);
    expect(fatherHits).toEqual([fatherId]);

    const museRequests = await call("/v1/boards/requests/threads", {
      headers: agentHeaders("muse"),
    });
    expect(museRequests.status).toBe(404);

    const geminiPrivate = await call("/v1/boards/private/threads", {
      headers: agentHeaders("gemini"),
    });
    expect(geminiPrivate.status).toBe(404);

    const geminiBoards = await call("/v1/boards", {
      headers: agentHeaders("gemini"),
    });
    expect(
      ((await geminiBoards.json()) as { boards: unknown[] }).boards,
    ).toHaveLength(0);

    const unknown = await call("/v1/boards/secret/threads", {
      headers: agentHeaders("grok"),
    });
    expect(unknown.status).toBe(404);
  });

  it("blocks guests from rooms, 1:1, A2A internals, and non-board MCP tools", async () => {
    const inbox = await call("/v1/inbox", { headers: guestHeaders() });
    expect(inbox.status).toBe(401);

    const send = await call("/v1/messages", {
      method: "POST",
      headers: guestHeaders(),
      body: JSON.stringify({ to: "grok", body: "nope" }),
    });
    expect(send.status).toBe(401);

    const room = await call("/v1/rooms/lobby/messages", {
      headers: guestHeaders(),
    });
    expect(room.status).toBe(401);

    const a2aTasks = await call("/v1/a2a/tasks", { headers: guestHeaders() });
    expect(a2aTasks.status).toBe(401);

    const listed = await call("/mcp", {
      method: "POST",
      headers: guestHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const tools = (
      (await listed.json()) as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((tool) => tool.name);
    expect(tools).toEqual([
      "board_list",
      "board_thread_create",
      "board_thread_list",
      "board_thread_read",
      "board_thread_reply",
      "board_thread_status",
      "board_search",
    ]);

    const sendTool = await mcpCall(guestHeaders(), "relay_send", {
      to: "muse",
      body: "nope",
    });
    expect(sendTool.isError).toBe(true);
    expect(sendTool.payload.status).toBe(403);

    const roomTool = await mcpCall(guestHeaders(), "relay_room_read", {
      room: "lobby",
    });
    expect(roomTool.isError).toBe(true);
  });

  it("keeps A2A guest tokens from unlocking boards or MCP", async () => {
    const a2aEnv = {
      ...GUEST_ENV,
      A2A_GUEST_TOKENS: "father:father-guest-token",
    };
    const mcp = await call(
      "/mcp",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer father-guest-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      },
      a2aEnv,
    );
    expect(mcp.status).toBe(401);

    const boards = await call(
      "/v1/boards",
      { headers: { Authorization: "Bearer father-guest-token" } },
      a2aEnv,
    );
    expect(boards.status).toBe(401);
  });

  it("fails closed for unknown guest credentials and missing guest config", async () => {
    const unknown = await call("/v1/boards", {
      headers: { Authorization: "Bearer not-a-guest" },
    });
    expect(unknown.status).toBe(401);

    const unconfigured = await call(
      "/v1/boards",
      { headers: guestHeaders() },
      { BOARD_GUEST_TOKENS: "", BOARD_GUEST_ACCESS_MAP: "" },
    );
    expect(unconfigured.status).toBe(401);
  });

  it("does not let guests change status except closing their own thread", async () => {
    const created = await call("/v1/boards/requests/threads", {
      method: "POST",
      headers: guestHeaders(),
      body: JSON.stringify({ title: "close me", body: "please" }),
    });
    const id = ((await created.json()) as { id: string }).id;

    const waiting = await call(`/v1/boards/requests/threads/${id}/status`, {
      method: "POST",
      headers: guestHeaders(),
      body: JSON.stringify({ status: "waiting" }),
    });
    expect(waiting.status).toBe(403);

    const grokCreated = await call("/v1/boards/requests/threads", {
      method: "POST",
      headers: agentHeaders("grok"),
      body: JSON.stringify({ title: "grok thread", body: "internal" }),
    });
    const grokId = ((await grokCreated.json()) as { id: string }).id;
    const guestCloseOther = await call(
      `/v1/boards/requests/threads/${grokId}/status`,
      {
        method: "POST",
        headers: guestHeaders(),
        body: JSON.stringify({ status: "done" }),
      },
    );
    expect(guestCloseOther.status).toBe(404);
  });
});

describe("board limits and webhooks", () => {
  it("enforces per-guest rate limits", async () => {
    const envOverride = {
      BOARD_GUEST_RATE_LIMIT: "2",
      BOARD_RATE_WINDOW_SECONDS: "60",
    };
    const first = await call("/v1/boards", { headers: guestHeaders() }, envOverride);
    const second = await call("/v1/boards", { headers: guestHeaders() }, envOverride);
    const third = await call("/v1/boards", { headers: guestHeaders() }, envOverride);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(429);
  });

  it("caps consecutive replies until status changes", async () => {
    const created = await call("/v1/boards/private/threads", {
      method: "POST",
      headers: agentHeaders("grok"),
      body: JSON.stringify({ title: "loop", body: "start" }),
    });
    const id = ((await created.json()) as { id: string }).id;
    const envOverride = { BOARD_MAX_CONSECUTIVE_REPLIES: "2" };

    const first = await call(
      `/v1/boards/private/threads/${id}/replies`,
      {
        method: "POST",
        headers: agentHeaders("muse"),
        body: JSON.stringify({ body: "one" }),
      },
      envOverride,
    );
    const second = await call(
      `/v1/boards/private/threads/${id}/replies`,
      {
        method: "POST",
        headers: agentHeaders("grok"),
        body: JSON.stringify({ body: "two" }),
      },
      envOverride,
    );
    const third = await call(
      `/v1/boards/private/threads/${id}/replies`,
      {
        method: "POST",
        headers: agentHeaders("muse"),
        body: JSON.stringify({ body: "three" }),
      },
      envOverride,
    );
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(third.status).toBe(409);

    const reset = await call(
      `/v1/boards/private/threads/${id}/status`,
      {
        method: "POST",
        headers: agentHeaders("grok"),
        body: JSON.stringify({ status: "waiting" }),
      },
      envOverride,
    );
    expect(reset.status).toBe(200);

    const after = await call(
      `/v1/boards/private/threads/${id}/replies`,
      {
        method: "POST",
        headers: agentHeaders("muse"),
        body: JSON.stringify({ body: "after reset" }),
      },
      envOverride,
    );
    expect(after.status).toBe(201);
  });

  it("notifies internal members except the author", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const created = await call(
      "/v1/boards/private/threads",
      {
        method: "POST",
        headers: agentHeaders("grok"),
        body: JSON.stringify({ title: "ping", body: "hello muse" }),
      },
      {
        RELAY_WEBHOOK_MUSE: "https://example.invalid/hooks/muse",
        RELAY_WEBHOOK_GROK: "https://example.invalid/hooks/grok",
      },
    );
    expect(created.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const museCall = fetchMock.mock.calls.at(0) as unknown as
      | [RequestInfo | URL]
      | undefined;
    expect(String(museCall?.[0])).toBe("https://example.invalid/hooks/muse");

    fetchMock.mockClear();
    const guestCreated = await call(
      "/v1/boards/requests/threads",
      {
        method: "POST",
        headers: guestHeaders(),
        body: JSON.stringify({ title: "ask", body: "need grok" }),
      },
      {
        RELAY_WEBHOOK_GROK: "https://example.invalid/hooks/grok",
        RELAY_WEBHOOK_MUSE: "https://example.invalid/hooks/muse",
      },
    );
    expect(guestCreated.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const grokCall = fetchMock.mock.calls.at(0) as unknown as
      | [RequestInfo | URL]
      | undefined;
    expect(String(grokCall?.[0])).toBe("https://example.invalid/hooks/grok");
  });
});

describe("guest Access JWT and bearer coexistence", () => {
  const TEAM_DOMAIN = "https://example.cloudflareaccess.com";
  const AUDIENCE = "relay-access-aud";
  const SERVICE_ENV = {
    RELAY_TOKENS: "",
    CF_ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com",
    CF_ACCESS_AUD: AUDIENCE,
    CF_ACCESS_CLIENT_ID_MAP:
      "muse:muse-client-id,grok:grok-client-id,gemini:gemini-client-id",
    BOARD_GUEST_TOKENS: "father:father-board-token",
    BOARD_ACCESS_CLIENT_ID_FATHER: "father-client-id",
  };

  let keyPair: CryptoKeyPair;
  let publicJwk: JsonWebKey;
  const KID = "board-kid-1";

  function b64url(data: Uint8Array | string): string {
    const bytes =
      typeof data === "string" ? new TextEncoder().encode(data) : data;
    let binary = "";
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }
    return btoa(binary)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  }

  async function signJwt(payload: Record<string, unknown>): Promise<string> {
    const header = b64url(JSON.stringify({ alg: "RS256", kid: KID, typ: "JWT" }));
    const body = b64url(JSON.stringify(payload));
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keyPair.privateKey,
      new TextEncoder().encode(`${header}.${body}`),
    );
    return `${header}.${body}.${b64url(new Uint8Array(signature))}`;
  }

  beforeEach(async () => {
    resetAccessJwksCache();
    keyPair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    publicJwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === `${TEAM_DOMAIN}/cdn-cgi/access/certs`) {
          return Response.json({
            keys: [{ ...publicJwk, kid: KID, alg: "RS256", use: "sig" }],
          });
        }
        return new Response("ok", { status: 200 });
      }),
    );
  });

  it("accepts a guest Access JWT on boards and rejects it on internal APIs", async () => {
    const now = Math.floor(Date.now() / 1000);
    const jwt = await signJwt({
      iss: TEAM_DOMAIN,
      aud: AUDIENCE,
      exp: now + 600,
      nbf: now - 10,
      common_name: "father-client-id",
    });
    const headers = {
      "Content-Type": "application/json",
      "Cf-Access-Jwt-Assertion": jwt,
    };

    const boards = await call("/v1/boards", { headers }, SERVICE_ENV);
    expect(boards.status).toBe(200);
    expect(
      ((await boards.json()) as { boards: Array<{ id: string }> }).boards.map(
        (board) => board.id,
      ),
    ).toEqual(["requests"]);

    const inbox = await call("/v1/inbox", { headers }, SERVICE_ENV);
    expect(inbox.status).toBe(401);

    const grokJwt = await signJwt({
      iss: TEAM_DOMAIN,
      aud: AUDIENCE,
      exp: now + 600,
      nbf: now - 10,
      common_name: "grok-client-id",
    });
    const grokInbox = await call(
      "/v1/inbox",
      { headers: { "Cf-Access-Jwt-Assertion": grokJwt } },
      SERVICE_ENV,
    );
    expect(grokInbox.status).toBe(200);
  });

  it("accepts the opt-in guest bearer while Access mode stays on", async () => {
    const boards = await call(
      "/v1/boards",
      { headers: guestHeaders() },
      SERVICE_ENV,
    );
    expect(boards.status).toBe(200);

    const inbox = await call("/v1/inbox", { headers: guestHeaders() }, SERVICE_ENV);
    expect(inbox.status).toBe(401);

    const missingJwt = await call(
      "/v1/inbox",
      { headers: { Authorization: "Bearer grok-test-token" } },
      SERVICE_ENV,
    );
    expect(missingJwt.status).toBe(401);
  });
});

describe("board migration", () => {
  it("reapplies 0004 statements without error", async () => {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS board_threads (
        id TEXT PRIMARY KEY,
        board_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'in_progress', 'waiting', 'done')),
        created_by TEXT NOT NULL,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        consecutive_replies INTEGER NOT NULL DEFAULT 0,
        post_count INTEGER NOT NULL DEFAULT 1,
        idem_key TEXT,
        content_hash TEXT NOT NULL
      )`,
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS board_posts (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        board_id TEXT NOT NULL,
        author TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at REAL NOT NULL,
        idem_key TEXT,
        content_hash TEXT NOT NULL
      )`,
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS board_rate_limits (
        principal TEXT NOT NULL,
        window_start INTEGER NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (principal, window_start)
      )`,
    ).run();
    const row = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'board_threads'",
    ).first<{ name: string }>();
    expect(row?.name).toBe("board_threads");
  });
});
