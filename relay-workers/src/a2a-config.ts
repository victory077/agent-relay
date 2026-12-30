import { knownAgents } from "./auth";
import {
  collectPrefixedEnv,
  parseAgentMap,
  parsePositiveInt,
} from "./config";

export const DEFAULT_A2A_TARGET = "grok";
export const DEFAULT_A2A_RATE_LIMIT = 30;
export const DEFAULT_A2A_RATE_WINDOW_SECONDS = 60;
export const DEFAULT_A2A_TASK_RETENTION_SECONDS = 90 * 24 * 60 * 60;
export const A2A_PROTOCOL_VERSION = "1.0";
export const GUEST_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

export type A2aGuest = {
  name: string;
  token: string | null;
  accessClientId: string | null;
  targets: string[];
};

function guestAccessMap(env: Env): Map<string, string> {
  const merged = parseAgentMap(env.A2A_GUEST_ACCESS_MAP);
  for (const [guest, clientId] of collectPrefixedEnv(
    env,
    "A2A_ACCESS_CLIENT_ID_",
    ["A2A_GUEST_ACCESS_MAP"],
  )) {
    merged.set(guest, clientId);
  }
  return merged;
}

function parseTargets(raw: string | undefined, guest: string): string[] {
  const map = parseAgentMap(raw);
  const value = map.get(guest);
  if (!value) {
    return [DEFAULT_A2A_TARGET];
  }
  const targets = value
    .split("|")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return targets.length > 0 ? [...new Set(targets)] : [DEFAULT_A2A_TARGET];
}

export function listA2aGuests(env: Env): A2aGuest[] {
  const tokens = parseAgentMap(env.A2A_GUEST_TOKENS);
  const accessIds = guestAccessMap(env);
  const names = new Set([...tokens.keys(), ...accessIds.keys()]);
  const agents = knownAgents(env);
  const guests: A2aGuest[] = [];

  for (const name of names) {
    const guest = name.trim().toLowerCase();
    if (!GUEST_NAME_PATTERN.test(guest) || agents.has(guest)) {
      continue;
    }
    const token = tokens.get(name)?.trim() || tokens.get(guest)?.trim() || null;
    const accessClientId =
      accessIds.get(name)?.trim() || accessIds.get(guest)?.trim() || null;
    if (!token && !accessClientId) {
      continue;
    }
    const targets = parseTargets(env.A2A_GUEST_TARGETS, guest).filter((target) =>
      agents.has(target),
    );
    if (targets.length === 0) {
      continue;
    }
    guests.push({
      name: guest,
      token,
      accessClientId,
      targets,
    });
  }

  guests.sort((a, b) => a.name.localeCompare(b.name));
  return guests;
}

export function a2aEnabled(env: Env): boolean {
  return listA2aGuests(env).length > 0;
}

export function findA2aGuest(env: Env, name: string): A2aGuest | null {
  return listA2aGuests(env).find((guest) => guest.name === name) ?? null;
}

export function a2aRateLimit(env: Env): number {
  return parsePositiveInt(env.A2A_RATE_LIMIT, DEFAULT_A2A_RATE_LIMIT);
}

export function a2aRateWindowSeconds(env: Env): number {
  return parsePositiveInt(
    env.A2A_RATE_WINDOW_SECONDS,
    DEFAULT_A2A_RATE_WINDOW_SECONDS,
  );
}

export function a2aTaskRetentionSeconds(env: Env): number {
  return parsePositiveInt(
    env.A2A_TASK_RETENTION_SECONDS,
    DEFAULT_A2A_TASK_RETENTION_SECONDS,
  );
}

export function a2aPublicBaseUrl(request: Request, env: Env): string {
  const configured = env.A2A_PUBLIC_URL?.trim();
  if (configured) {
    return configured.replace(/\/+$/, "");
  }
  return new URL(request.url).origin;
}
