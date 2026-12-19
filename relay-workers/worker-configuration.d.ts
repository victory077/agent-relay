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
    [key: string]: unknown;
  }
}

interface Env extends Cloudflare.Env {}
