import { parseAgentMap } from "./config";
import { sha256Bytes, timingSafeEqual, timingSafeEqualStrings } from "./crypto";

export type AuthSuccess = { ok: true; agent: string };
export type AuthFailure = { ok: false; status: 401 | 503; error: string };
export type AuthResult = AuthSuccess | AuthFailure;

export async function authenticate(
  request: Request,
  env: Env,
): Promise<AuthResult> {
  const tokens = parseAgentMap(env.RELAY_TOKENS);
  if (tokens.size === 0) {
    return { ok: false, status: 503, error: "auth not configured" };
  }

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

  const accessMap = parseAgentMap(env.CF_ACCESS_CLIENT_ID_MAP);
  if (accessMap.size > 0) {
    const expected = accessMap.get(matched);
    const actual = request.headers.get("CF-Access-Client-Id") ?? "";
    if (!expected || !(await timingSafeEqualStrings(expected, actual))) {
      return { ok: false, status: 401, error: "unauthorized" };
    }
  }

  return { ok: true, agent: matched };
}

export function knownAgents(env: Env): Set<string> {
  return new Set(parseAgentMap(env.RELAY_TOKENS).keys());
}
