import {
  normalizeTeamDomain,
  verifyAccessJwt,
} from "./access-jwt";
import { parseAgentMap, resolveAccessClientMap } from "./config";
import { sha256Bytes, timingSafeEqual, timingSafeEqualStrings } from "./crypto";

export type AuthSuccess = { ok: true; agent: string };
export type AuthFailure = { ok: false; status: 401 | 500 | 503; error: string };
export type AuthResult = AuthSuccess | AuthFailure;

function bearerTokens(env: Env): Map<string, string> {
  return parseAgentMap(env.RELAY_TOKENS);
}

function accessClientMap(env: Env): Map<string, string> {
  return resolveAccessClientMap(env);
}

function serviceTokenModeReady(env: Env): boolean {
  return Boolean(
    accessClientMap(env).size > 0 &&
      env.CF_ACCESS_TEAM_DOMAIN?.trim() &&
      env.CF_ACCESS_AUD?.trim(),
  );
}

async function authenticateBearer(
  request: Request,
  env: Env,
  tokens: Map<string, string>,
): Promise<AuthResult> {
  const header = request.headers.get("Authorization") ?? "";
  if (!header.startsWith("Bearer ")) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  const presented = header.slice("Bearer ".length);
  if (!presented) {
    return { ok: false, status: 401, error: "unauthorized" };
  }

  const presentedHash = await sha256Bytes(presented);
  let matched: string | null = null;
  for (const [agent, token] of tokens) {
    const tokenHash = await sha256Bytes(token);
    if (timingSafeEqual(presentedHash, tokenHash)) {
      matched = agent;
    }
  }
  if (!matched) {
    return { ok: false, status: 401, error: "unauthorized" };
  }

  const accessMap = accessClientMap(env);
  if (accessMap.size > 0) {
    const expected = accessMap.get(matched);
    const actual = request.headers.get("CF-Access-Client-Id") ?? "";
    if (!expected || !(await timingSafeEqualStrings(expected, actual))) {
      return { ok: false, status: 401, error: "unauthorized" };
    }
  }

  return { ok: true, agent: matched };
}

async function agentForClientId(
  accessMap: Map<string, string>,
  clientId: string,
): Promise<string | null> {
  let matched: string | null = null;
  for (const [agent, mappedId] of accessMap) {
    if (await timingSafeEqualStrings(mappedId, clientId)) {
      matched = agent;
    }
  }
  return matched;
}

async function authenticateServiceToken(
  request: Request,
  env: Env,
): Promise<AuthResult> {
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion") ?? "";
  if (!jwt) {
    return { ok: false, status: 401, error: "unauthorized" };
  }

  const teamDomain = normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN ?? "");
  const audience = (env.CF_ACCESS_AUD ?? "").trim();
  const payload = await verifyAccessJwt(jwt, teamDomain, audience);
  if (!payload) {
    return { ok: false, status: 401, error: "unauthorized" };
  }

  const headerClientId = request.headers.get("CF-Access-Client-Id");
  if (
    headerClientId &&
    !(await timingSafeEqualStrings(payload.common_name, headerClientId))
  ) {
    return { ok: false, status: 401, error: "unauthorized" };
  }

  const agent = await agentForClientId(accessClientMap(env), payload.common_name);
  if (!agent) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  return { ok: true, agent };
}

export async function authenticate(
  request: Request,
  env: Env,
): Promise<AuthResult> {
  const tokens = bearerTokens(env);
  if (tokens.size > 0) {
    return authenticateBearer(request, env, tokens);
  }

  const accessMap = accessClientMap(env);
  if (accessMap.size > 0) {
    if (!serviceTokenModeReady(env)) {
      return { ok: false, status: 503, error: "auth not configured" };
    }
    return authenticateServiceToken(request, env);
  }

  return { ok: false, status: 503, error: "auth not configured" };
}

export function knownAgents(env: Env): Set<string> {
  const tokens = bearerTokens(env);
  if (tokens.size > 0) {
    return new Set(tokens.keys());
  }
  return new Set(accessClientMap(env).keys());
}
