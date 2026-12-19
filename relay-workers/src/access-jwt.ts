type Jwk = JsonWebKey & { kid?: string; alg?: string; use?: string };

type JwksCache = {
  domain: string;
  keys: Map<string, Jwk>;
};

const CLOCK_SKEW_SECONDS = 60;
let jwksCache: JwksCache | null = null;

export function resetAccessJwksCache(): void {
  jwksCache = null;
}

export function normalizeTeamDomain(raw: string): string {
  let domain = raw.trim();
  if (!/^https?:\/\//i.test(domain)) {
    domain = `https://${domain}`;
  }
  return domain.replace(/\/+$/, "");
}

function decodeBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
  const binary = atob(padded + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJson(input: string): Record<string, unknown> | null {
  try {
    const text = new TextDecoder().decode(decodeBase64Url(input));
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function fetchJwks(teamDomain: string): Promise<Map<string, Jwk>> {
  const response = await fetch(`${teamDomain}/cdn-cgi/access/certs`);
  if (!response.ok) {
    throw new Error("jwks fetch failed");
  }
  const body = (await response.json()) as { keys?: Jwk[] };
  const keys = new Map<string, Jwk>();
  for (const key of body.keys ?? []) {
    if (typeof key.kid === "string" && key.kid) {
      keys.set(key.kid, key);
    }
  }
  return keys;
}

async function getKey(
  teamDomain: string,
  kid: string,
  allowRefresh: boolean,
): Promise<Jwk | null> {
  if (!jwksCache || jwksCache.domain !== teamDomain) {
    jwksCache = { domain: teamDomain, keys: await fetchJwks(teamDomain) };
  }
  const cached = jwksCache.keys.get(kid);
  if (cached) {
    return cached;
  }
  if (!allowRefresh) {
    return null;
  }
  jwksCache = { domain: teamDomain, keys: await fetchJwks(teamDomain) };
  return jwksCache.keys.get(kid) ?? null;
}

function audienceMatches(aud: unknown, expected: string): boolean {
  if (typeof aud === "string") {
    return aud === expected;
  }
  if (Array.isArray(aud)) {
    return aud.some((item) => item === expected);
  }
  return false;
}

export type AccessJwtPayload = {
  common_name: string;
};

export async function verifyAccessJwt(
  token: string,
  teamDomain: string,
  audience: string,
  nowSeconds = Date.now() / 1000,
): Promise<AccessJwtPayload | null> {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }
  const [headerPart, payloadPart, signaturePart] = parts;
  if (!headerPart || !payloadPart || !signaturePart) {
    return null;
  }

  const header = decodeJson(headerPart);
  const payload = decodeJson(payloadPart);
  if (!header || !payload) {
    return null;
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
    return null;
  }

  let jwk: Jwk | null;
  try {
    jwk = await getKey(teamDomain, header.kid, true);
  } catch {
    return null;
  }
  if (!jwk) {
    return null;
  }

  let verified = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      decodeBase64Url(signaturePart),
      new TextEncoder().encode(`${headerPart}.${payloadPart}`),
    );
  } catch {
    return null;
  }
  if (!verified) {
    return null;
  }

  if (payload.iss !== teamDomain) {
    return null;
  }
  if (!audienceMatches(payload.aud, audience)) {
    return null;
  }
  if (typeof payload.exp !== "number" || payload.exp <= nowSeconds) {
    return null;
  }
  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== "number" || payload.nbf > nowSeconds + CLOCK_SKEW_SECONDS)
  ) {
    return null;
  }
  if (typeof payload.common_name !== "string" || payload.common_name === "") {
    return null;
  }
  return { common_name: payload.common_name };
}
