declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    RELAY_TOKENS?: string;
    CF_ACCESS_CLIENT_ID_MAP?: string;
    CF_ACCESS_TEAM_DOMAIN?: string;
    CF_ACCESS_AUD?: string;
    RELAY_WEBHOOKS?: string;
    MESSAGE_TTL_SECONDS?: string;
    MAX_BODY_BYTES?: string;
    ACKED_RETENTION_SECONDS?: string;
    ROOM_MESSAGE_TTL_SECONDS?: string;
    A2A_GUEST_TOKENS?: string;
    A2A_GUEST_ACCESS_MAP?: string;
    A2A_GUEST_TARGETS?: string;
    A2A_PUBLIC_URL?: string;
    A2A_RATE_LIMIT?: string;
    A2A_RATE_WINDOW_SECONDS?: string;
    A2A_TASK_RETENTION_SECONDS?: string;
    [key: string]: unknown;
  }
}

interface Env extends Cloudflare.Env {}
