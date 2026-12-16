/**
 * Cloudflare Access (Managed OAuth) front door.
 *
 * Access runs the OAuth flow (dynamic client registration + PKCE) for the MCP client, signs the person in
 * with the configured identity provider and forwards the request with `Cf-Access-Jwt-Assertion`.
 * The server does not trust the Access policy alone: it verifies the JWT itself (RS256 against the team's
 * published keys, issuer, audience tag, expiry, user e-mail and subject) and checks an e-mail allowlist.
 *
 * Only public signing keys are cached; identities and tokens are never stored or logged.
 */

export type AccessSettings = {
  /** https://<team>.cloudflareaccess.com */
  teamDomain: string;
  /** Application Audience (AUD) tag of the Access application */
  audience: string;
  /** Exact addresses (`user@example.com`) or whole domains (`@example.com`), lower case. Empty = nobody. */
  users: string[];
};

export type AccessUser = { email: string; sub: string };

export type AccessErrorCode =
  | "ACCESS_JWT_INVALID"
  | "ACCESS_JWT_EXPIRED"
  | "ACCESS_USER_REQUIRED"
  | "ACCESS_USER_NOT_ALLOWED"
  | "ACCESS_KEYS_UNAVAILABLE";

export class AccessError extends Error {
  constructor(public code: AccessErrorCode) {
    super(code);
    this.name = "AccessError";
  }
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

const KEY_TTL_MS = 10 * 60 * 1000;
const SKEW_S = 60;
const MAX_JWT_LENGTH = 16_384;
const keyCache = new Map<string, { keys: Map<string, CryptoKey>; expires: number }>();

/** Domain-entry or address pattern accepted in the allowlist. Wildcards are rejected. */
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
export const ALLOWLIST_ENTRY_RE = new RegExp(`^(?:[^\\s@,*]+)?@${LABEL}(?:\\.${LABEL})+$`);
export const TEAM_DOMAIN_RE = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;
export const AUD_RE = /^[a-f0-9]{64}$/;

function decodeJson(part: string | undefined): Record<string, unknown> {
  if (!part || !/^[A-Za-z0-9_-]+$/.test(part)) throw new AccessError("ACCESS_JWT_INVALID");
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new AccessError("ACCESS_JWT_INVALID");
  }
}

async function loadKeys(teamDomain: string, fetcher: Fetcher, force = false): Promise<Map<string, CryptoKey>> {
  const cached = keyCache.get(teamDomain);
  if (!force && cached && cached.expires > Date.now()) return cached.keys;
  let body: unknown;
  try {
    const res = await fetcher(`${teamDomain}/cdn-cgi/access/certs`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error();
    }
    body = await res.json();
  } catch {
    throw new AccessError("ACCESS_KEYS_UNAVAILABLE");
  }
  const keys = new Map<string, CryptoKey>();
  const list = (body as { keys?: unknown })?.keys;
  for (const jwk of Array.isArray(list) ? (list as Record<string, unknown>[]) : []) {
    if (jwk?.kty !== "RSA" || typeof jwk.kid !== "string" || (jwk.alg && jwk.alg !== "RS256")) continue;
    try {
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", n: String(jwk.n), e: String(jwk.e), alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      keys.set(jwk.kid, key);
    } catch {
      // skip malformed key
    }
  }
  if (!keys.size) throw new AccessError("ACCESS_KEYS_UNAVAILABLE");
  keyCache.set(teamDomain, { keys, expires: Date.now() + KEY_TTL_MS });
  return keys;
}

/** Verifies an Access JWT and returns the person it was issued for. Throws AccessError. */
export async function verifyAccessJwt(
  jwt: string,
  settings: Pick<AccessSettings, "teamDomain" | "audience">,
  fetcher: Fetcher = fetch,
  now = Date.now(),
): Promise<AccessUser> {
  if (typeof jwt !== "string" || jwt.length > MAX_JWT_LENGTH) throw new AccessError("ACCESS_JWT_INVALID");
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new AccessError("ACCESS_JWT_INVALID");
  const header = decodeJson(parts[0]);
  const claims = decodeJson(parts[1]);
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new AccessError("ACCESS_JWT_INVALID");

  let keys = await loadKeys(settings.teamDomain, fetcher);
  // Access rotates keys: one forced refresh for an unknown key id, never more.
  if (!keys.has(header.kid)) keys = await loadKeys(settings.teamDomain, fetcher, true);
  const key = keys.get(header.kid);
  if (!key || !/^[A-Za-z0-9_-]+$/.test(parts[2]!)) throw new AccessError("ACCESS_JWT_INVALID");
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    Buffer.from(parts[2]!, "base64url"),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!valid) throw new AccessError("ACCESS_JWT_INVALID");

  const seconds = Math.floor(now / 1000);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== settings.teamDomain || !audiences.includes(settings.audience)) throw new AccessError("ACCESS_JWT_INVALID");
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp + SKEW_S < seconds) {
    throw new AccessError("ACCESS_JWT_EXPIRED");
  }
  if (typeof claims.nbf === "number" && claims.nbf - SKEW_S > seconds) throw new AccessError("ACCESS_JWT_INVALID");
  // Service tokens carry no user identity; this mode is for people only.
  if (
    typeof claims.email !== "string" ||
    !/^[^\s@]{1,128}@[^\s@]{1,253}$/.test(claims.email) ||
    typeof claims.sub !== "string" ||
    !claims.sub
  ) {
    throw new AccessError("ACCESS_USER_REQUIRED");
  }
  return { email: claims.email.toLowerCase(), sub: claims.sub };
}

/** true if the address is listed exactly or its whole domain is listed (`@example.com`, no subdomains). */
export function isListed(list: string[], email: string): boolean {
  const at = email.lastIndexOf("@");
  return at > 0 && (list.includes(email) || list.includes(email.slice(at)));
}

/** Verifies the JWT and the allowlist. Throws AccessError. */
export async function authenticateAccess(jwt: string, settings: AccessSettings, fetcher: Fetcher = fetch): Promise<AccessUser> {
  const user = await verifyAccessJwt(jwt, settings, fetcher);
  if (!isListed(settings.users, user.email)) throw new AccessError("ACCESS_USER_NOT_ALLOWED");
  return user;
}

/** Test hook. */
export function clearAccessKeyCache() {
  keyCache.clear();
}
