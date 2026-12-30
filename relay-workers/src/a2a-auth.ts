import { normalizeTeamDomain, verifyAccessJwt } from "./access-jwt";
import { listA2aGuests, type A2aGuest } from "./a2a-config";
import { sha256Bytes, timingSafeEqual, timingSafeEqualStrings } from "./crypto";

export type A2aAuthSuccess = { ok: true; guest: A2aGuest };
export type A2aAuthFailure = {
  ok: false;
  status: 401 | 503;
  error: string;
};
export type A2aAuthResult = A2aAuthSuccess | A2aAuthFailure;

function accessReady(env: Env): boolean {
  return Boolean(
    env.CF_ACCESS_TEAM_DOMAIN?.trim() && env.CF_ACCESS_AUD?.trim(),
  );
}

async function matchGuestToken(
  guests: A2aGuest[],
  presented: string,
): Promise<A2aGuest | null> {
  const presentedHash = await sha256Bytes(presented);
  let matched: A2aGuest | null = null;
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
  guests: A2aGuest[],
  clientId: string,
): Promise<A2aGuest | null> {
  let matched: A2aGuest | null = null;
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

export async function authenticateA2aGuest(
  request: Request,
  env: Env,
): Promise<A2aAuthResult> {
  const guests = listA2aGuests(env);
  if (guests.length === 0) {
    return { ok: false, status: 503, error: "a2a not configured" };
  }

  const header = request.headers.get("Authorization") ?? "";
  if (header.startsWith("Bearer ")) {
    const presented = header.slice("Bearer ".length);
    if (presented) {
      const guest = await matchGuestToken(guests, presented);
      if (guest) {
        return { ok: true, guest };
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
      return { ok: true, guest };
    }
  }

  return { ok: false, status: 401, error: "unauthorized" };
}
