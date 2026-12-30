export type WebhookTarget = {
  url: string;
  headers: Record<string, string>;
};

export type WebhookPayload = {
  id: string;
  sender: string;
  to: string;
  kind: string;
  body: string;
  reply_to?: string;
  created_at: number;
};

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function targetFromUnknown(value: unknown): WebhookTarget | null {
  if (typeof value === "string") {
    return isHttpUrl(value) ? { url: value, headers: {} } : null;
  }
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.url !== "string" || !isHttpUrl(record.url)) {
    return null;
  }
  const headers: Record<string, string> = {};
  if (record.headers && typeof record.headers === "object") {
    for (const [key, headerValue] of Object.entries(
      record.headers as Record<string, unknown>,
    )) {
      if (typeof headerValue === "string") {
        headers[key] = headerValue;
      }
    }
  }
  if (
    typeof record.secret_header === "string" &&
    typeof record.secret === "string" &&
    record.secret_header
  ) {
    headers[record.secret_header] = record.secret;
  }
  return { url: record.url, headers };
}

function targetFromEnvValue(raw: string): WebhookTarget | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith("{")) {
    try {
      return targetFromUnknown(JSON.parse(trimmed) as unknown);
    } catch {
      return null;
    }
  }
  return targetFromUnknown(trimmed);
}

export function resolveWebhooks(env: Env): Map<string, WebhookTarget> {
  const merged = parseWebhooks(env.RELAY_WEBHOOKS);
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (!key.startsWith("RELAY_WEBHOOK_") || key === "RELAY_WEBHOOKS") {
      continue;
    }
    if (typeof value !== "string") {
      continue;
    }
    const agent = key.slice("RELAY_WEBHOOK_".length).toLowerCase();
    const target = targetFromEnvValue(value);
    if (agent && target) {
      merged.set(agent, target);
    }
  }
  return merged;
}

export function parseWebhooks(
  raw: string | undefined,
): Map<string, WebhookTarget> {
  const out = new Map<string, WebhookTarget>();
  if (!raw || !raw.trim()) {
    return out;
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return out;
      }
      for (const [agent, value] of Object.entries(
        parsed as Record<string, unknown>,
      )) {
        const target = targetFromUnknown(value);
        if (agent && target) {
          out.set(agent, target);
        }
      }
    } catch {
      return out;
    }
    return out;
  }

  for (const part of trimmed.split(",")) {
    const item = part.trim();
    if (!item) {
      continue;
    }
    const idx = item.indexOf(":");
    if (idx <= 0) {
      continue;
    }
    const agent = item.slice(0, idx).trim();
    const url = item.slice(idx + 1).trim();
    if (agent && isHttpUrl(url)) {
      out.set(agent, { url, headers: {} });
    }
  }
  return out;
}

export type RoomWebhookPayload = {
  id: string;
  room: string;
  sender: string;
  body: string;
  mentions: string[];
  reply_to?: string;
  created_at: number;
};

async function postWebhook(
  target: WebhookTarget,
  payload: unknown,
): Promise<void> {
  try {
    await fetch(target.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...target.headers,
      },
      body: JSON.stringify(payload),
    });
  } catch {
    // Notification failure must not affect message persistence.
  }
}

export async function notifyRecipient(
  env: Env,
  payload: WebhookPayload,
): Promise<void> {
  const hooks = resolveWebhooks(env);
  const target = hooks.get(payload.to);
  if (!target) {
    return;
  }
  await postWebhook(target, payload);
}

export async function notifyRoomMentions(
  env: Env,
  payload: RoomWebhookPayload,
  recipients: string[],
): Promise<void> {
  if (recipients.length === 0) {
    return;
  }
  const hooks = resolveWebhooks(env);
  await Promise.all(
    recipients.map(async (agent) => {
      const target = hooks.get(agent);
      if (!target) {
        return;
      }
      await postWebhook(target, { ...payload, to: agent });
    }),
  );
}

export type BoardWebhookPayload = {
  type: "board_thread" | "board_reply";
  board: string;
  thread_id: string;
  post_id: string;
  sender: string;
  title: string;
  body: string;
  status: string;
  created_at: number;
};

export async function notifyBoardMembers(
  env: Env,
  payload: BoardWebhookPayload,
  recipients: string[],
): Promise<void> {
  if (recipients.length === 0) {
    return;
  }
  const hooks = resolveWebhooks(env);
  await Promise.all(
    recipients.map(async (agent) => {
      if (agent === payload.sender) {
        return;
      }
      const target = hooks.get(agent);
      if (!target) {
        return;
      }
      await postWebhook(target, { ...payload, to: agent });
    }),
  );
}
