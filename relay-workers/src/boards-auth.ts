import { normalizeTeamDomain, verifyAccessJwt } from "./access-jwt";
import { authenticate, knownAgents, type AuthResult } from "./auth";
import { collectPrefixedEnv, parseAgentMap } from "./config";
import { sha256Bytes, timingSafeEqual, timingSafeEqualStrings } from "./crypto";
import {
  BOARD_MEMBER_PATTERN,
  declaredGuestIds,
  declaredInternalIds,
} from "./boards-config";

export type BoardCaller = {
  id: string;
  kind: "internal" | "guest";
};

export type BoardAuthSuccess = { ok: true; caller: BoardCaller };
export type BoardAuthFailure = {
  ok: false;
  status: 401 | 500 | 503;
  error: string;
};
export type BoardAuthResult = BoardAuthSuccess | BoardAuthFailure;

export type BoardGuest = {
  name: string;
  token: string | null;
  accessClientId: string | null;
};

function guestAccessMap(env: Env): Map<string, string> {
  const merged = parseAgentMap(env.BOARD_GUEST_ACCESS_MAP);
  for (const [guest, clientId] of collectPrefixedEnv(
    env,
    "BOARD_ACCESS_CLIENT_ID_",
    ["BOARD_GUEST_ACCESS_MAP"],
  )) {
    merged.set(guest, clientId);
  }
  return merged;
}

function accessReady(env: Env): boolean {
  return Boolean(
    env.CF_ACCESS_TEAM_DOMAIN?.trim() && env.CF_ACCESS_AUD?.trim(),
  );
}

export function listBoardGuests(env: Env): BoardGuest[] {
  const tokens = parseAgentMap(env.BOARD_GUEST_TOKENS);
  const accessIds = guestAccessMap(env);
  const names = new Set([...tokens.keys(), ...accessIds.keys()]);
  const agents = knownAgents(env);
  const declared = declaredGuestIds();
  const internals = declaredInternalIds();
  const guests: BoardGuest[] = [];

  for (const name of names) {
    const guest = name.trim().toLowerCase();
    if (!BOARD_MEMBER_PATTERN.test(guest)) {
      continue;
    }
    if (agents.has(guest) || internals.has(guest) || !declared.has(guest)) {
      continue;
    }
    const token = tokens.get(name)?.trim() || tokens.get(guest)?.trim() || null;
    const accessClientId =
      accessIds.get(name)?.trim() || accessIds.get(guest)?.trim() || null;
    if (!token && !accessClientId) {
      continue;
    }
    guests.push({ name: guest, token, accessClientId });
  }

  guests.sort((a, b) => a.name.localeCompare(b.name));
  return guests;
}

export function boardGuestsConfigured(env: Env): boolean {
  return listBoardGuests(env).length > 0;
}

async function matchGuestToken(
  guests: BoardGuest[],
  presented: string,
): Promise<BoardGuest | null> {
  const presentedHash = await sha256Bytes(presented);
  let matched: BoardGuest | null = null;
  for (const guest of guests) {
    if (!guest.token) {
      continue;
    }
    const tokenHash = await sha256Bytes(guest.token);
    if (timingSafeEqual(presentedHash, tokenHash)) {
      matched = guest;
    }
  }
  return matched;
}

async function matchGuestAccessId(
  guests: BoardGuest[],
  clientId: string,
): Promise<BoardGuest | null> {
  let matched: BoardGuest | null = null;
  for (const guest of guests) {
    if (
      guest.accessClientId &&
      (await timingSafeEqualStrings(guest.accessClientId, clientId))
    ) {
      matched = guest;
    }
  }
  return matched;
}

export async function authenticateBoardGuest(
  request: Request,
  env: Env,
): Promise<BoardAuthResult> {
  const guests = listBoardGuests(env);
  if (guests.length === 0) {
    return { ok: false, status: 401, error: "unauthorized" };
  }

  const header = request.headers.get("Authorization") ?? "";
  if (header.startsWith("Bearer ")) {
    const presented = header.slice("Bearer ".length);
    if (presented) {
      const guest = await matchGuestToken(guests, presented);
      if (guest) {
        return { ok: true, caller: { id: guest.name, kind: "guest" } };
      }
    }
  }

  const jwt = request.headers.get("Cf-Access-Jwt-Assertion") ?? "";
  if (jwt) {
    if (!accessReady(env)) {
      return { ok: false, status: 503, error: "auth not configured" };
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
    const guest = await matchGuestAccessId(guests, payload.common_name);
    if (guest) {
      return { ok: true, caller: { id: guest.name, kind: "guest" } };
    }
  }

  return { ok: false, status: 401, error: "unauthorized" };
}

export async function authenticateMcpCaller(
  request: Request,
  env: Env,
): Promise<BoardAuthResult> {
  const internal: AuthResult = await authenticate(request, env);
  if (internal.ok) {
    return {
      ok: true,
      caller: { id: internal.agent, kind: "internal" },
    };
  }

  const guest = await authenticateBoardGuest(request, env);
  if (guest.ok) {
    return guest;
  }

  if (internal.status === 503 && !boardGuestsConfigured(env)) {
    return internal;
  }
  if (guest.status === 503 && internal.status !== 401) {
    return guest;
  }
  if (internal.status === 503) {
    return internal;
  }
  return { ok: false, status: internal.status, error: internal.error };
}
