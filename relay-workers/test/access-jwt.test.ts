import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAccessJwksCache } from "../src/access-jwt";
import worker from "../src/index";

const TEAM_DOMAIN = "https://example.cloudflareaccess.com";
const AUDIENCE = "relay-access-aud";
const CLIENT_IDS = {
  muse: "muse-client-id",
  grok: "grok-client-id",
  gemini: "gemini-client-id",
} as const;

const SERVICE_ENV = {
  RELAY_TOKENS: "",
  CF_ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com",
  CF_ACCESS_AUD: AUDIENCE,
  CF_ACCESS_CLIENT_ID_MAP:
    "muse:muse-client-id,grok:grok-client-id,gemini:gemini-client-id",
};

type Agent = keyof typeof CLIENT_IDS;

let keyPair: CryptoKeyPair;
let publicJwk: JsonWebKey;
const KID = "test-kid-1";

function b64url(data: Uint8Array | string): string {
  const bytes =
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function signJwt(
  payload: Record<string, unknown>,
  kid = KID,
): Promise<string> {
  const header = b64url(JSON.stringify({ alg: "RS256", kid, typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    keyPair.privateKey,
    new TextEncoder().encode(`${header}.${body}`),
  );
  return `${header}.${body}.${b64url(new Uint8Array(signature))}`;
}

function validPayload(
  agent: Agent,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: TEAM_DOMAIN,
    aud: AUDIENCE,
    exp: now + 600,
    nbf: now - 10,
    common_name: CLIENT_IDS[agent],
    ...extra,
  };
}

function mockJwksAndPassthrough(): void {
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
}

async function call(
  path: string,
  init: RequestInit = {},
  envOverride: Partial<Env> = SERVICE_ENV,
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

async function jwtHeaders(
  agent: Agent,
  extra: Record<string, string> = {},
  payloadExtra: Record<string, unknown> = {},
): Promise<Record<string, string>> {
  return {
    "Content-Type": "application/json",
    "Cf-Access-Jwt-Assertion": await signJwt(validPayload(agent, payloadExtra)),
    ...extra,
  };
}

beforeEach(async () => {
  resetAccessJwksCache();
  await env.DB.prepare("DELETE FROM messages").run();
  await env.DB.prepare("DELETE FROM room_messages").run();
  await env.DB.prepare("DELETE FROM a2a_message_ids").run();
  await env.DB.prepare("DELETE FROM a2a_tasks").run();
  await env.DB.prepare("DELETE FROM a2a_rate_limits").run();
  await env.DB.prepare("DELETE FROM board_posts").run();
  await env.DB.prepare("DELETE FROM board_threads").run();
  await env.DB.prepare("DELETE FROM board_rate_limits").run();
  if (!keyPair) {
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
    publicJwk = (await crypto.subtle.exportKey(
      "jwk",
      keyPair.publicKey,
    )) as JsonWebKey;
  }
  mockJwksAndPassthrough();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetAccessJwksCache();
});

describe("Cloudflare Access Service Token JWT mode", () => {
  it("authenticates /v1 and /mcp with a valid JWT and no Authorization header", async () => {
    const send = await call("/v1/messages", {
      method: "POST",
      headers: await jwtHeaders("muse"),
      body: JSON.stringify({ to: "grok", kind: "task", body: "jwt task" }),
    });
    expect(send.status).toBe(201);

    const inbox = await call("/v1/inbox", {
      headers: await jwtHeaders("grok"),
    });
    expect(inbox.status).toBe(200);
    const inboxBody = (await inbox.json()) as {
      messages: Array<{ body: string; sender: string }>;
    };
    expect(inboxBody.messages[0]).toMatchObject({
      body: "jwt task",
      sender: "muse",
    });

    const room = await call("/v1/rooms/lobby/messages", {
      method: "POST",
      headers: await jwtHeaders("muse"),
      body: JSON.stringify({ body: "hello room", mentions: ["grok"] }),
    });
    expect(room.status).toBe(201);

    const mcpSend = await call("/mcp", {
      method: "POST",
      headers: await jwtHeaders("muse"),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "relay_send",
          arguments: { to: "gemini", body: "mcp jwt" },
        },
      }),
    });
    expect(mcpSend.status).toBe(200);
    const mcpSendBody = (await mcpSend.json()) as {
      result: { content: Array<{ text: string }> };
    };
    expect(JSON.parse(mcpSendBody.result.content[0]!.text)).toMatchObject({
      created: true,
    });

    const mcpPoll = await call("/mcp", {
      method: "POST",
      headers: await jwtHeaders("gemini"),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "relay_poll", arguments: {} },
      }),
    });
    const pollBody = (await mcpPoll.json()) as {
      result: { content: Array<{ text: string }> };
    };
    expect(JSON.parse(pollBody.result.content[0]!.text).messages[0].body).toBe(
      "mcp jwt",
    );

    const mcpRoom = await call("/mcp", {
      method: "POST",
      headers: await jwtHeaders("grok"),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "relay_room_post",
          arguments: { room: "lobby", body: "from grok" },
        },
      }),
    });
    expect(mcpRoom.status).toBe(200);
  });

  it("validates recipients and mentions from CF_ACCESS_CLIENT_ID_MAP", async () => {
    const unknownTo = await call("/v1/messages", {
      method: "POST",
      headers: await jwtHeaders("muse"),
      body: JSON.stringify({ to: "nobody", body: "nope" }),
    });
    expect(unknownTo.status).toBe(400);

    const unknownMention = await call("/v1/rooms/lobby/messages", {
      method: "POST",
      headers: await jwtHeaders("muse"),
      body: JSON.stringify({ body: "hi", mentions: ["nobody"] }),
    });
    expect(unknownMention.status).toBe(400);

    const known = await call("/v1/messages", {
      method: "POST",
      headers: await jwtHeaders("muse"),
      body: JSON.stringify({ to: "grok", body: "ok" }),
    });
    expect(known.status).toBe(201);
  });

  it("accepts aud as a string array and matching CF-Access-Client-Id", async () => {
    const res = await call("/v1/inbox", {
      headers: await jwtHeaders(
        "muse",
        { "CF-Access-Client-Id": CLIENT_IDS.muse },
        { aud: ["other-aud", AUDIENCE] },
      ),
    });
    expect(res.status).toBe(200);
  });

  it("rejects missing, tampered, and claim-invalid JWTs", async () => {
    const missing = await call("/v1/inbox", {
      headers: { "CF-Access-Client-Id": CLIENT_IDS.muse },
    });
    expect(missing.status).toBe(401);

    const valid = await signJwt(validPayload("muse"));
    const tampered = `${valid.slice(0, -2)}aa`;
    const tamperedRes = await call("/v1/inbox", {
      headers: { "Cf-Access-Jwt-Assertion": tampered },
    });
    expect(tamperedRes.status).toBe(401);

    const wrongAud = await call("/v1/inbox", {
      headers: await jwtHeaders("muse", {}, { aud: "wrong-aud" }),
    });
    expect(wrongAud.status).toBe(401);

    const wrongIss = await call("/v1/inbox", {
      headers: await jwtHeaders("muse", {}, { iss: "https://evil.example" }),
    });
    expect(wrongIss.status).toBe(401);

    const expired = await call("/v1/inbox", {
      headers: await jwtHeaders("muse", {}, { exp: Math.floor(Date.now() / 1000) - 5 }),
    });
    expect(expired.status).toBe(401);

    const unknownName = await call("/v1/inbox", {
      headers: await jwtHeaders("muse", {}, { common_name: "unknown-client" }),
    });
    expect(unknownName.status).toBe(401);

    const mismatch = await call("/v1/inbox", {
      headers: await jwtHeaders("muse", {
        "CF-Access-Client-Id": CLIENT_IDS.grok,
      }),
    });
    expect(mismatch.status).toBe(401);
  });

  it("fails closed when Service Token mode is incomplete", async () => {
    const missingDomain = await call(
      "/v1/inbox",
      { headers: { "CF-Access-Client-Id": CLIENT_IDS.muse } },
      {
        RELAY_TOKENS: "",
        CF_ACCESS_CLIENT_ID_MAP: SERVICE_ENV.CF_ACCESS_CLIENT_ID_MAP,
        CF_ACCESS_AUD: AUDIENCE,
      },
    );
    expect([500, 503]).toContain(missingDomain.status);

    const missingAud = await call(
      "/v1/inbox",
      { headers: { "CF-Access-Client-Id": CLIENT_IDS.muse } },
      {
        RELAY_TOKENS: "",
        CF_ACCESS_CLIENT_ID_MAP: SERVICE_ENV.CF_ACCESS_CLIENT_ID_MAP,
        CF_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
      },
    );
    expect([500, 503]).toContain(missingAud.status);

    const nothing = await call(
      "/mcp",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      },
      { RELAY_TOKENS: "" },
    );
    expect([401, 503]).toContain(nothing.status);
  });
});

const PER_AGENT_ENV = {
  RELAY_TOKENS: "",
  CF_ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com",
  CF_ACCESS_AUD: AUDIENCE,
  CF_ACCESS_CLIENT_ID_MUSE: CLIENT_IDS.muse,
  CF_ACCESS_CLIENT_ID_GROK: CLIENT_IDS.grok,
};

describe("per-agent Access client id and webhook secrets", () => {
  it("authenticates /v1 and /mcp from CF_ACCESS_CLIENT_ID_<AGENT> without MAP or RELAY_TOKENS", async () => {
    const send = await call(
      "/v1/messages",
      {
        method: "POST",
        headers: await jwtHeaders("muse"),
        body: JSON.stringify({ to: "grok", body: "per-agent jwt" }),
      },
      PER_AGENT_ENV,
    );
    expect(send.status).toBe(201);

    const inbox = await call(
      "/v1/inbox",
      { headers: await jwtHeaders("grok") },
      PER_AGENT_ENV,
    );
    expect(inbox.status).toBe(200);
    const inboxBody = (await inbox.json()) as {
      messages: Array<{ body: string }>;
    };
    expect(inboxBody.messages[0]?.body).toBe("per-agent jwt");

    const unknownTo = await call(
      "/v1/messages",
      {
        method: "POST",
        headers: await jwtHeaders("muse"),
        body: JSON.stringify({ to: "gemini", body: "not registered" }),
      },
      PER_AGENT_ENV,
    );
    expect(unknownTo.status).toBe(400);

    const mcp = await call(
      "/mcp",
      {
        method: "POST",
        headers: await jwtHeaders("grok"),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "relay_poll", arguments: {} },
        }),
      },
      PER_AGENT_ENV,
    );
    expect(mcp.status).toBe(200);
    const mcpBody = (await mcp.json()) as {
      result: { content: Array<{ text: string }> };
    };
    expect(JSON.parse(mcpBody.result.content[0]!.text).messages[0].body).toBe(
      "per-agent jwt",
    );
  });

  it("fires RELAY_WEBHOOK_MUSE and prefers it over RELAY_WEBHOOKS", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${TEAM_DOMAIN}/cdn-cgi/access/certs`) {
        return Response.json({
          keys: [{ ...publicJwk, kid: KID, alg: "RS256", use: "sig" }],
        });
      }
      return new Response("ok", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await call(
      "/v1/messages",
      {
        method: "POST",
        headers: await jwtHeaders("grok"),
        body: JSON.stringify({ to: "muse", body: "hook muse" }),
      },
      {
        ...PER_AGENT_ENV,
        RELAY_WEBHOOKS: JSON.stringify({
          muse: { url: "https://example.invalid/hooks/old-muse" },
        }),
        RELAY_WEBHOOK_MUSE: "https://example.invalid/hooks/muse",
      },
    );
    expect(res.status).toBe(201);
    const webhookCalls = fetchMock.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => url.startsWith("https://example.invalid/"));
    expect(webhookCalls).toEqual(["https://example.invalid/hooks/muse"]);
  });

  it("lets a guest Access service token call A2A without becoming a relay agent", async () => {
    const guestEnv = {
      ...PER_AGENT_ENV,
      A2A_ACCESS_CLIENT_ID_FATHER: "father-client-id",
    };
    const jwt = await signJwt({
      iss: TEAM_DOMAIN,
      aud: AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 600,
      nbf: Math.floor(Date.now() / 1000) - 10,
      common_name: "father-client-id",
    });
    const listed = await call(
      "/a2a",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "A2A-Version": "1.0",
          "Cf-Access-Jwt-Assertion": jwt,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "ListTasks",
          params: {},
        }),
      },
      guestEnv,
    );
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      result: { tasks: [], nextPageToken: "" },
    });

    const inbox = await call(
      "/v1/inbox",
      { headers: { "Cf-Access-Jwt-Assertion": jwt } },
      guestEnv,
    );
    expect(inbox.status).toBe(401);

    const rooms = await call(
      "/v1/rooms/lobby/messages",
      { headers: { "Cf-Access-Jwt-Assertion": jwt } },
      guestEnv,
    );
    expect(rooms.status).toBe(401);
  });

  it("fails closed when per-agent client ids are set without team domain or aud", async () => {
    const missingDomain = await call(
      "/v1/inbox",
      { headers: await jwtHeaders("muse") },
      {
        RELAY_TOKENS: "",
        CF_ACCESS_CLIENT_ID_MUSE: CLIENT_IDS.muse,
        CF_ACCESS_CLIENT_ID_GROK: CLIENT_IDS.grok,
        CF_ACCESS_AUD: AUDIENCE,
      },
    );
    expect([500, 503]).toContain(missingDomain.status);

    const missingAud = await call(
      "/mcp",
      {
        method: "POST",
        headers: await jwtHeaders("muse"),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      },
      {
        RELAY_TOKENS: "",
        CF_ACCESS_CLIENT_ID_MUSE: CLIENT_IDS.muse,
        CF_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
      },
    );
    expect([500, 503]).toContain(missingAud.status);
  });
});
