export const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
export const DEFAULT_ACKED_RETENTION_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_ROOM_LIMIT = 50;
export const MAX_ROOM_LIMIT = 200;
export const DEFAULT_MCP_POLL_LIMIT = 100;
export const MAX_MCP_POLL_LIMIT = 100;
export const DEFAULT_MCP_ROOM_LIMIT = 50;
export const MAX_MCP_ROOM_LIMIT = 100;
export const MCP_MAX_REQUEST_BYTES = 128 * 1024;
export const ROOM_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;
export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26";

export const MESSAGE_KINDS = ["chat", "task", "result"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export function collectPrefixedEnv(
  env: Env,
  prefix: string,
  exclude: readonly string[],
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (!key.startsWith(prefix) || exclude.includes(key)) {
      continue;
    }
    if (typeof value !== "string") {
      continue;
    }
    const trimmed = value.trim();
    const agent = key.slice(prefix.length).toLowerCase();
    if (!trimmed || !agent) {
      continue;
    }
    out.set(agent, trimmed);
  }
  return out;
}

export function resolveAccessClientMap(env: Env): Map<string, string> {
  const merged = parseAgentMap(env.CF_ACCESS_CLIENT_ID_MAP);
  for (const [agent, clientId] of collectPrefixedEnv(
    env,
    "CF_ACCESS_CLIENT_ID_",
    ["CF_ACCESS_CLIENT_ID_MAP"],
  )) {
    merged.set(agent, clientId);
  }
  return merged;
}

export function parseAgentMap(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) {
    return map;
  }
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const idx = trimmed.indexOf(":");
    if (idx <= 0) {
      continue;
    }
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (key && value) {
      map.set(key, value);
    }
  }
  return map;
}

export function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
): number {
  if (!raw) {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    return fallback;
  }
  return Math.floor(n);
}

export function nowSeconds(): number {
  return Date.now() / 1000;
}

export function isMessageKind(value: string): value is MessageKind {
  return (MESSAGE_KINDS as readonly string[]).includes(value);
}

export function isValidRoomName(room: string): boolean {
  return ROOM_NAME_PATTERN.test(room);
}

export function parseOptionalPositiveInt(
  raw: string | undefined,
): number | null {
  if (!raw) {
    return null;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    return null;
  }
  return Math.floor(n);
}
