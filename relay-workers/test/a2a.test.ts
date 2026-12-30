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

const GUEST_ENV = {
  A2A_GUEST_TOKENS: "father:father-guest-token,uncle:uncle-guest-token",
  A2A_GUEST_TARGETS: "father:grok,uncle:grok",
  A2A_PUBLIC_URL: "",
  A2A_GUEST_ACCESS_MAP: "",
};

const DISABLED_A2A_ENV = {
  A2A_GUEST_TOKENS: "",
  A2A_GUEST_ACCESS_MAP: "",
  A2A_ACCESS_CLIENT_ID_FATHER: "",
  A2A_PUBLIC_URL: "",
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
    { ...env, ...envOverride } as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

function agentHeaders(agent: Agent): Record<string, string> {
  return {
    Authorization: `Bearer ${TOKENS[agent]}`,
    "Content-Type": "application/json",
  };
}

function guestHeaders(
  token = "father-guest-token",
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "A2A-Version": "1.0",
    ...extra,
  };
}

async function a2a(
  method: string,
  params: unknown,
  options: {
    token?: string;
    env?: Partial<Env>;
    headers?: Record<string, string>;
    id?: number;
  } = {},
): Promise<Record<string, unknown>> {
  const res = await call(
    "/a2a",
    {
      method: "POST",
      headers: guestHeaders(options.token, options.headers),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: options.id ?? 1,
        method,
        params,
      }),
    },
    { ...GUEST_ENV, ...options.env },
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

function sendParams(text: string, extra: Record<string, unknown> = {}) {
  return {
    message: {
      messageId: crypto.randomUUID(),
      role: "ROLE_USER",
      parts: [{ text }],
      ...extra,
    },
    configuration: { returnImmediately: true },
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

describe("A2A disabled until configured", () => {
  it("hides the agent card and JSON-RPC endpoint when no guests are set", async () => {
    const card = await call("/.well-known/agent-card.json", {}, DISABLED_A2A_ENV);
    expect(card.status).toBe(404);

    const rpc = await call(
      "/a2a",
      {
        method: "POST",
        headers: guestHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "x" } }),
      },
      DISABLED_A2A_ENV,
    );
    expect(rpc.status).toBe(404);
  });
});

describe("A2A agent card and auth", () => {
  it("serves a v1 Agent Card that advertises only implemented capabilities", async () => {
    const res = await call("/.well-known/agent-card.json", {}, GUEST_ENV);
    expect(res.status).toBe(200);
    const card = (await res.json()) as Record<string, unknown>;
    expect(card.name).toBe("agent-relay");
    expect(card.capabilities).toEqual({
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
    });
    expect(card.supportedInterfaces).toEqual([
      {
        url: "https://relay.test/a2a",
        protocolBinding: "JSONRPC",
        protocolVersion: "1.0",
      },
    ]);
    expect(card.defaultInputModes).toEqual(["text/plain", "application/json"]);
  });

  it("rejects missing credentials, internal agent tokens, and unsupported versions", async () => {
    const missing = await call(
      "/a2a",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "A2A-Version": "1.0" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks", params: {} }),
      },
      GUEST_ENV,
    );
    expect(missing.status).toBe(401);

    const internal = await call(
      "/a2a",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKENS.grok}`,
          "Content-Type": "application/json",
          "A2A-Version": "1.0",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks", params: {} }),
      },
      GUEST_ENV,
    );
    expect(internal.status).toBe(401);

    const version = await a2a("ListTasks", {}, { headers: { "A2A-Version": "0.3" } });
    expect(version.error).toMatchObject({ code: -32009 });
  });

  it("accepts a guest bearer token even when RELAY_TOKENS is configured", async () => {
    const listed = await a2a("ListTasks", {});
    expect(listed.result).toMatchObject({ tasks: [], nextPageToken: "", pageSize: 50 });
  });
});

describe("A2A happy path", () => {
  it("creates a task, delivers it to grok through inbox and webhook, and returns the artifact", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const sent = await a2a("SendMessage", sendParams("please help"), {
      env: {
        RELAY_WEBHOOK_GROK: "https://example.invalid/hooks/grok",
      },
    });
    const task = (sent.result as { task: Record<string, unknown> }).task;
    expect(task.status).toMatchObject({ state: "TASK_STATE_SUBMITTED" });
    expect(task.id).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const inbox = await call("/v1/inbox", { headers: agentHeaders("grok") });
    const payload = (await inbox.json()) as {
      messages: Array<{ sender: string; kind: string; body: string; reply_to?: string }>;
    };
    expect(payload.messages).toHaveLength(1);
    expect(payload.messages[0]).toMatchObject({
      sender: "father",
      kind: "task",
      reply_to: task.id,
    });
    expect(payload.messages[0]?.body).toContain("please help");
    expect(payload.messages[0]?.body).toContain(String(task.id));

    const working = await call(`/v1/a2a/tasks/${task.id}/working`, {
      method: "POST",
      headers: agentHeaders("grok"),
    });
    expect(working.status).toBe(200);

    const completed = await call(`/v1/a2a/tasks/${task.id}/complete`, {
      method: "POST",
      headers: agentHeaders("grok"),
      body: JSON.stringify({ body: "here is the answer" }),
    });
    expect(completed.status).toBe(200);

    const got = await a2a("GetTask", { id: task.id });
    const current = got.result as {
      status: { state: string };
      artifacts: Array<{ parts: Array<{ text: string }> }>;
    };
    expect(current.status.state).toBe("TASK_STATE_COMPLETED");
    expect(current.artifacts[0]?.parts[0]?.text).toBe("here is the answer");
  });

  it("lets grok ask for input over MCP and continue the same task", async () => {
    const sent = await a2a("SendMessage", sendParams("need details"));
    const taskId = ((sent.result as { task: { id: string } }).task.id);

    const asked = await call("/mcp", {
      method: "POST",
      headers: agentHeaders("grok"),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "relay_a2a_input_required",
          arguments: { id: taskId, body: "which day?" },
        },
      }),
    });
    expect(asked.status).toBe(200);

    const waiting = await a2a("GetTask", { id: taskId, historyLength: 0 });
    expect((waiting.result as { status: { state: string }; history?: unknown }).status.state).toBe(
      "TASK_STATE_INPUT_REQUIRED",
    );
    expect((waiting.result as { history?: unknown }).history).toBeUndefined();

    const continued = await a2a(
      "SendMessage",
      sendParams("tomorrow", { taskId, contextId: (waiting.result as { contextId: string }).contextId }),
    );
    expect(
      ((continued.result as { task: { status: { state: string } } }).task.status.state),
    ).toBe("TASK_STATE_SUBMITTED");
  });

  it("cancels a submitted task and rejects cancel after completion", async () => {
    const sent = await a2a("SendMessage", sendParams("cancel me"));
    const taskId = (sent.result as { task: { id: string } }).task.id;
    const canceled = await a2a("CancelTask", { id: taskId });
    expect((canceled.result as { status: { state: string } }).status.state).toBe(
      "TASK_STATE_CANCELED",
    );

    const again = await a2a("CancelTask", { id: taskId });
    expect(again.error).toMatchObject({ code: -32002 });
  });
});

describe("A2A isolation and guest restrictions", () => {
  it("hides another guest's task and blocks muse/gemini/rooms through every path", async () => {
    const sent = await a2a("SendMessage", sendParams("private"));
    const taskId = (sent.result as { task: { id: string } }).task.id;

    const stolen = await a2a("GetTask", { id: taskId }, { token: "uncle-guest-token" });
    expect(stolen.error).toMatchObject({ code: -32001 });

    const listed = await a2a("ListTasks", {}, { token: "uncle-guest-token" });
    expect((listed.result as { tasks: unknown[] }).tasks).toHaveLength(0);

    const guestInbox = await call("/v1/inbox", {
      headers: { Authorization: "Bearer father-guest-token" },
    });
    expect(guestInbox.status).toBe(401);

    const guestMcp = await call("/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer father-guest-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(guestMcp.status).toBe(401);

    const guestRoom = await call("/v1/rooms/lobby/messages", {
      headers: { Authorization: "Bearer father-guest-token" },
    });
    expect(guestRoom.status).toBe(401);

    const museComplete = await call(`/v1/a2a/tasks/${taskId}/complete`, {
      method: "POST",
      headers: agentHeaders("muse"),
      body: JSON.stringify({ body: "nope" }),
    });
    expect(museComplete.status).toBe(404);

    const geminiList = await call("/v1/a2a/tasks", {
      headers: agentHeaders("gemini"),
    });
    expect(geminiList.status).toBe(200);
    expect(((await geminiList.json()) as { tasks: unknown[] }).tasks).toHaveLength(0);

    const toMuse = await a2a("SendMessage", {
      ...sendParams("hi muse"),
      tenant: "muse",
    });
    expect(toMuse.error).toMatchObject({ code: -32602 });
  });

  it("keeps grok/muse/gemini direct messaging unchanged", async () => {
    const res = await call("/v1/messages", {
      method: "POST",
      headers: agentHeaders("muse"),
      body: JSON.stringify({ to: "gemini", body: "still works" }),
    });
    expect(res.status).toBe(201);
  });
});

describe("A2A rate limit and unsupported operations", () => {
  it("returns 429 after the guest exceeds the configured window", async () => {
    const envOverride = { ...GUEST_ENV, A2A_RATE_LIMIT: "2", A2A_RATE_WINDOW_SECONDS: "60" };
    const first = await call(
      "/a2a",
      {
        method: "POST",
        headers: guestHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks", params: {} }),
      },
      envOverride,
    );
    const second = await call(
      "/a2a",
      {
        method: "POST",
        headers: guestHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ListTasks", params: {} }),
      },
      envOverride,
    );
    const third = await call(
      "/a2a",
      {
        method: "POST",
        headers: guestHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ListTasks", params: {} }),
      },
      envOverride,
    );
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(429);
  });

  it("rejects streaming and push notification methods", async () => {
    const streaming = await a2a("SendStreamingMessage", sendParams("stream"));
    expect(streaming.error).toMatchObject({ code: -32004 });
    const push = await a2a("CreateTaskPushNotificationConfig", {
      url: "https://example.invalid/hook",
    });
    expect(push.error).toMatchObject({ code: -32003 });
  });
});
