export const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
export const DEFAULT_ACKED_RETENTION_SECONDS = 7 * 24 * 60 * 60;

export const MESSAGE_KINDS = ["chat", "task", "result"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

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
