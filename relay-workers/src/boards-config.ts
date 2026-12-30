import boardsJson from "../boards.json";
import { parsePositiveInt } from "./config";

export const BOARD_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
export const BOARD_MEMBER_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
export const BOARD_KINDS = ["private", "request"] as const;
export const BOARD_ROLES = ["internal", "guest"] as const;
export const BOARD_STATUSES = [
  "open",
  "in_progress",
  "waiting",
  "done",
] as const;
export const GUEST_VISIBILITIES = ["own", "board"] as const;

export const DEFAULT_BOARD_MAX_POSTS = 40;
export const DEFAULT_BOARD_MAX_CONSECUTIVE_REPLIES = 8;
export const DEFAULT_BOARD_RETENTION_SECONDS = 90 * 24 * 60 * 60;
export const DEFAULT_BOARD_RATE_LIMIT = 60;
export const DEFAULT_BOARD_GUEST_RATE_LIMIT = 30;
export const DEFAULT_BOARD_RATE_WINDOW_SECONDS = 60;
export const DEFAULT_BOARD_LIST_LIMIT = 50;
export const MAX_BOARD_LIST_LIMIT = 100;
export const MAX_BOARD_TITLE_CHARS = 200;
export const MIN_BOARD_SEARCH_CHARS = 1;
export const MAX_BOARD_SEARCH_CHARS = 200;

export type BoardKind = (typeof BOARD_KINDS)[number];
export type BoardRole = (typeof BOARD_ROLES)[number];
export type BoardStatus = (typeof BOARD_STATUSES)[number];
export type GuestVisibility = (typeof GUEST_VISIBILITIES)[number];

export type BoardMember = {
  id: string;
  role: BoardRole;
};

export type BoardDefinition = {
  id: string;
  kind: BoardKind;
  title: string;
  guest_visibility: GuestVisibility;
  members: BoardMember[];
};

export type BoardLimits = {
  max_posts_per_thread: number;
  max_consecutive_replies: number;
  retention_seconds: number;
  rate_limit: number;
  guest_rate_limit: number;
  rate_window_seconds: number;
};

export type BoardConfig = {
  version: 1;
  limits: BoardLimits;
  boards: BoardDefinition[];
};

export type BoardConfigResult =
  | { ok: true; config: BoardConfig }
  | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function positiveInt(value: unknown, fallback: number, field: string, errors: string[]): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    errors.push(`${field} must be a positive integer`);
    return fallback;
  }
  return value;
}

export function validateBoardConfig(raw: unknown): BoardConfigResult {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { ok: false, errors: ["boards config must be an object"] };
  }
  if (raw.version !== 1) {
    errors.push("version must be 1");
  }

  const limitsRaw = raw.limits === undefined ? {} : raw.limits;
  if (!isRecord(limitsRaw)) {
    errors.push("limits must be an object");
  }
  const limitsSource = isRecord(limitsRaw) ? limitsRaw : {};
  const limits: BoardLimits = {
    max_posts_per_thread: positiveInt(
      limitsSource.max_posts_per_thread,
      DEFAULT_BOARD_MAX_POSTS,
      "limits.max_posts_per_thread",
      errors,
    ),
    max_consecutive_replies: positiveInt(
      limitsSource.max_consecutive_replies,
      DEFAULT_BOARD_MAX_CONSECUTIVE_REPLIES,
      "limits.max_consecutive_replies",
      errors,
    ),
    retention_seconds: positiveInt(
      limitsSource.retention_seconds,
      DEFAULT_BOARD_RETENTION_SECONDS,
      "limits.retention_seconds",
      errors,
    ),
    rate_limit: positiveInt(
      limitsSource.rate_limit,
      DEFAULT_BOARD_RATE_LIMIT,
      "limits.rate_limit",
      errors,
    ),
    guest_rate_limit: positiveInt(
      limitsSource.guest_rate_limit,
      DEFAULT_BOARD_GUEST_RATE_LIMIT,
      "limits.guest_rate_limit",
      errors,
    ),
    rate_window_seconds: positiveInt(
      limitsSource.rate_window_seconds,
      DEFAULT_BOARD_RATE_WINDOW_SECONDS,
      "limits.rate_window_seconds",
      errors,
    ),
  };

  if (!Array.isArray(raw.boards) || raw.boards.length === 0) {
    errors.push("boards must be a non-empty array");
    return { ok: false, errors };
  }

  const boards: BoardDefinition[] = [];
  const seenBoards = new Set<string>();

  for (const [index, item] of raw.boards.entries()) {
    const prefix = `boards[${index}]`;
    if (!isRecord(item)) {
      errors.push(`${prefix} must be an object`);
      continue;
    }
    if (typeof item.id !== "string" || !BOARD_ID_PATTERN.test(item.id)) {
      errors.push(`${prefix}.id is invalid`);
      continue;
    }
    if (seenBoards.has(item.id)) {
      errors.push(`duplicate board id: ${item.id}`);
    }
    seenBoards.add(item.id);

    if (item.kind !== "private" && item.kind !== "request") {
      errors.push(`${prefix}.kind must be private or request`);
    }
    const kind: BoardKind = item.kind === "request" ? "request" : "private";

    if (typeof item.title !== "string" || item.title.trim() === "") {
      errors.push(`${prefix}.title is required`);
    }

    let guestVisibility: GuestVisibility = "own";
    if (item.guest_visibility !== undefined) {
      if (item.guest_visibility !== "own" && item.guest_visibility !== "board") {
        errors.push(`${prefix}.guest_visibility must be own or board`);
      } else {
        guestVisibility = item.guest_visibility;
      }
    }
    if (kind === "private" && item.guest_visibility !== undefined) {
      errors.push(`${prefix}: private boards cannot set guest_visibility`);
    }

    if (!Array.isArray(item.members) || item.members.length === 0) {
      errors.push(`${prefix}.members must be a non-empty array`);
      continue;
    }

    const members: BoardMember[] = [];
    const seenMembers = new Set<string>();
    let internalCount = 0;
    let guestCount = 0;
    for (const [memberIndex, memberRaw] of item.members.entries()) {
      const memberPrefix = `${prefix}.members[${memberIndex}]`;
      if (!isRecord(memberRaw)) {
        errors.push(`${memberPrefix} must be an object`);
        continue;
      }
      if (
        typeof memberRaw.id !== "string" ||
        !BOARD_MEMBER_PATTERN.test(memberRaw.id)
      ) {
        errors.push(`${memberPrefix}.id is invalid`);
        continue;
      }
      if (seenMembers.has(memberRaw.id)) {
        errors.push(`${prefix}: duplicate member ${memberRaw.id}`);
      }
      seenMembers.add(memberRaw.id);
      if (memberRaw.role !== "internal" && memberRaw.role !== "guest") {
        errors.push(`${memberPrefix}.role must be internal or guest`);
        continue;
      }
      if (kind === "private" && memberRaw.role === "guest") {
        errors.push(`${prefix}: private boards cannot include guests`);
      }
      if (memberRaw.role === "internal") {
        internalCount += 1;
      } else {
        guestCount += 1;
      }
      members.push({ id: memberRaw.id, role: memberRaw.role });
    }
    if (internalCount === 0) {
      errors.push(`${prefix} needs at least one internal member`);
    }
    if (kind === "request" && guestCount === 0) {
      errors.push(`${prefix}: request boards need at least one guest`);
    }

    boards.push({
      id: item.id,
      kind,
      title: typeof item.title === "string" ? item.title.trim() : item.id,
      guest_visibility: kind === "request" ? guestVisibility : "own",
      members,
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, config: { version: 1, limits, boards } };
}

const loaded = validateBoardConfig(boardsJson);

export function loadBoardConfig(): BoardConfigResult {
  return loaded;
}

export function boardConfigOrNull(): BoardConfig | null {
  return loaded.ok ? loaded.config : null;
}

export function findBoard(boardId: string): BoardDefinition | null {
  const config = boardConfigOrNull();
  if (!config) {
    return null;
  }
  return config.boards.find((board) => board.id === boardId) ?? null;
}

export function membershipOf(
  board: BoardDefinition,
  memberId: string,
): BoardMember | null {
  return board.members.find((member) => member.id === memberId) ?? null;
}

export function boardsForMember(memberId: string): BoardDefinition[] {
  const config = boardConfigOrNull();
  if (!config) {
    return [];
  }
  return config.boards.filter((board) => membershipOf(board, memberId));
}

export function isBoardStatus(value: string): value is BoardStatus {
  return (BOARD_STATUSES as readonly string[]).includes(value);
}

export function boardLimits(env: Env): BoardLimits {
  const config = boardConfigOrNull();
  const base = config?.limits ?? {
    max_posts_per_thread: DEFAULT_BOARD_MAX_POSTS,
    max_consecutive_replies: DEFAULT_BOARD_MAX_CONSECUTIVE_REPLIES,
    retention_seconds: DEFAULT_BOARD_RETENTION_SECONDS,
    rate_limit: DEFAULT_BOARD_RATE_LIMIT,
    guest_rate_limit: DEFAULT_BOARD_GUEST_RATE_LIMIT,
    rate_window_seconds: DEFAULT_BOARD_RATE_WINDOW_SECONDS,
  };
  return {
    max_posts_per_thread: parsePositiveInt(
      env.BOARD_MAX_POSTS_PER_THREAD,
      base.max_posts_per_thread,
    ),
    max_consecutive_replies: parsePositiveInt(
      env.BOARD_MAX_CONSECUTIVE_REPLIES,
      base.max_consecutive_replies,
    ),
    retention_seconds: parsePositiveInt(
      env.BOARD_RETENTION_SECONDS,
      base.retention_seconds,
    ),
    rate_limit: parsePositiveInt(env.BOARD_RATE_LIMIT, base.rate_limit),
    guest_rate_limit: parsePositiveInt(
      env.BOARD_GUEST_RATE_LIMIT,
      base.guest_rate_limit,
    ),
    rate_window_seconds: parsePositiveInt(
      env.BOARD_RATE_WINDOW_SECONDS,
      base.rate_window_seconds,
    ),
  };
}

export function declaredGuestIds(): Set<string> {
  const config = boardConfigOrNull();
  const ids = new Set<string>();
  if (!config) {
    return ids;
  }
  for (const board of config.boards) {
    for (const member of board.members) {
      if (member.role === "guest") {
        ids.add(member.id);
      }
    }
  }
  return ids;
}

export function declaredInternalIds(): Set<string> {
  const config = boardConfigOrNull();
  const ids = new Set<string>();
  if (!config) {
    return ids;
  }
  for (const board of config.boards) {
    for (const member of board.members) {
      if (member.role === "internal") {
        ids.add(member.id);
      }
    }
  }
  return ids;
}
