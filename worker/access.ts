// ADR-0002: the admin surface sits behind Cloudflare Access, and the Worker
// checks the assertion itself. Access in front is not enough: a request that
// reaches the Worker some other way (workers.dev, a misrouted rule) must still
// fail. WebCrypto only; no JWT library.

export type AccessConfig = { teamDomain: string; aud: string };

type Jwk = JsonWebKey & { kid?: string };
type Jwks = { keys: Jwk[] };

const b64urlToBytes = (s: string): Uint8Array<ArrayBuffer> => {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

const decodeJson = (s: string): unknown =>
  JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

type ParsedJwt = {
  signingInput: string;
  signature: Uint8Array<ArrayBuffer>;
  kid: string;
  email: string;
};

/**
 * Parses and validates header and claims before touching JWKS or WebCrypto, so
 * malformed, expired, or wrong-audience tokens never trigger a JWKS fetch.
 */
function parseAndCheckClaims(
  token: string,
  config: AccessConfig,
  nowSeconds: number,
): ParsedJwt | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;
    const header = decodeJson(h) as { alg?: string; kid?: string };
    if (header.alg !== "RS256" || !header.kid) return null;

    const claims = decodeJson(p) as {
      iss?: string;
      aud?: string | string[];
      exp?: number;
      nbf?: number;
      email?: string;
    };
    if (claims.iss !== `https://${config.teamDomain}`) return null;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(config.aud)) return null;
    if (typeof claims.exp !== "number" || claims.exp <= nowSeconds) return null;
    if (typeof claims.nbf === "number" && claims.nbf > nowSeconds + 60) return null;

    return {
      signingInput: `${h}.${p}`,
      signature: b64urlToBytes(s),
      kid: header.kid,
      email: claims.email ?? "",
    };
  } catch {
    return null;
  }
}

async function verifySignature(parsed: ParsedJwt, jwks: Jwks): Promise<boolean> {
  try {
    const jwk = jwks.keys.find((k) => k.kid === parsed.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      parsed.signature,
      new TextEncoder().encode(parsed.signingInput),
    );
  } catch {
    return false;
  }
}

/**
 * Verifies a `Cf-Access-Jwt-Assertion`: RS256 signature against the team's
 * keys, then issuer, audience and expiry. Returns the caller's email, or null
 * for anything wrong. Never throws.
 */
export async function verifyAccessJwt(
  token: string,
  config: AccessConfig,
  jwks: Jwks,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<{ email: string } | null> {
  const parsed = parseAndCheckClaims(token, config, nowSeconds);
  if (!parsed) return null;
  return (await verifySignature(parsed, jwks)) ? { email: parsed.email } : null;
}

const JWKS_TTL_MS = 60 * 60 * 1000;
const JWKS_TTL_SECONDS = 3600;
const JWKS_MIN_REFETCH_MS = 60 * 1000;
const JWKS_FETCH_TIMEOUT_MS = 5000;
let cached: { teamDomain: string; at: number; jwks: Jwks } | null = null;
let lastCachedUrl: string | null = null;

function edgeCache(): Cache | null {
  try {
    return typeof caches !== "undefined" ? (caches as unknown as { default?: Cache }).default ?? null : null;
  } catch {
    return null;
  }
}

/**
 * The team's signing keys, cached for an hour in both isolate memory and the
 * Cloudflare edge cache (`caches.default`). A key id or signature miss forces
 * one refetch, throttled to once per minute.
 */
async function loadJwks(teamDomain: string, force: boolean): Promise<Jwks> {
  if (cached && cached.teamDomain === teamDomain) {
    const age = Date.now() - cached.at;
    // A forced refetch is itself limited to one a minute, so a stream of bad
    // tokens cannot turn into a stream of requests to the team domain.
    if (age < (force ? JWKS_MIN_REFETCH_MS : JWKS_TTL_MS)) return cached.jwks;
  }

  const jwksUrl = `https://${teamDomain}/cdn-cgi/access/certs`;
  const cache = edgeCache();
  if (!force && cache) {
    try {
      const hit = await cache.match(jwksUrl);
      if (hit) {
        const jwks = (await hit.json()) as Jwks;
        if (jwks && Array.isArray(jwks.keys)) {
          cached = { teamDomain, at: Date.now(), jwks };
          lastCachedUrl = jwksUrl;
          return jwks;
        }
      }
    } catch {
      /* fall through to origin fetch */
    }
  }

  const response = await fetch(jwksUrl, { signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`jwks ${response.status}`);
  const jwks = (await response.json()) as Jwks;
  if (!jwks || !Array.isArray(jwks.keys)) throw new Error("jwks invalid");

  cached = { teamDomain, at: Date.now(), jwks };
  lastCachedUrl = jwksUrl;
  if (cache) {
    try {
      await cache.put(
        jwksUrl,
        new Response(JSON.stringify(jwks), {
          headers: {
            "content-type": "application/json",
            "cache-control": `public, max-age=${JWKS_TTL_SECONDS}`,
          },
        }),
      );
    } catch {
      /* edge cache write is best-effort */
    }
  }
  return jwks;
}

/** Test hook: forget the cached keys in memory and edge cache. */
export function resetJwksCache(): void {
  const url = lastCachedUrl;
  cached = null;
  lastCachedUrl = null;
  if (url) {
    const cache = edgeCache();
    if (cache) void cache.delete(url).catch(() => {});
  }
}

export type AccessEnv = {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ADMIN_DEV_BYPASS?: string;
};

const isLocalHost = (hostname: string) =>
  hostname === "localhost" || hostname === "127.0.0.1";

/**
 * Decides whether this request may touch the admin surface. Fails closed: with
 * no Access settings it denies everyone. The one bypass needs both a local
 * hostname and ADMIN_DEV_BYPASS in .dev.vars, which production never has.
 */
export async function authorizeAdmin(
  request: Request,
  env: AccessEnv,
): Promise<{ ok: true; email: string } | { ok: false; status: 401 | 403 }> {
  const hostname = new URL(request.url).hostname;
  if (env.ADMIN_DEV_BYPASS === "1" && isLocalHost(hostname)) {
    return { ok: true, email: "dev@localhost" };
  }
  const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim();
  const aud = env.ACCESS_AUD?.trim();
  if (!teamDomain || !aud) return { ok: false, status: 403 };

  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return { ok: false, status: 401 };

  const config = { teamDomain, aud };
  const parsed = parseAndCheckClaims(token, config, Math.floor(Date.now() / 1000));
  if (!parsed) return { ok: false, status: 401 };

  try {
    let ok = await verifySignature(parsed, await loadJwks(teamDomain, false));
    if (!ok) {
      // A rotated key looks like a missing kid or bad signature. Refetch once.
      ok = await verifySignature(parsed, await loadJwks(teamDomain, true));
    }
    return ok ? { ok: true, email: parsed.email } : { ok: false, status: 401 };
  } catch {
    return { ok: false, status: 403 };
  }
}
