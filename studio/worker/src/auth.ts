/**
 * Authentication seam. Every /api request passes through `authenticate` before any handler runs.
 *
 * Fail closed: with no verifier configured and no local dev bypass, every request gets 401.
 * Client-sent identity is never trusted: `Cf-Access-Authenticated-User-Email` and similar headers
 * are ignored; only a verified Access JWT (Phase F) or the token-gated local dev bypass counts.
 *
 * TODO(Phase F): implement `accessJwtVerifier` — verify `Cf-Access-Jwt-Assertion` against the team
 * JWKS (`<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`), check `iss` = ACCESS_TEAM_DOMAIN,
 * `aud` contains ACCESS_AUD, `exp`/`nbf`, RS256 only, and the email against an allowlist.
 * `ctx.access` is NOT available to Workers with static assets, so this must stay in the Worker.
 */

export interface Identity {
  email: string;
  /** How the identity was established. */
  via: "access" | "dev-bypass";
}

export interface AuthEnv {
  /** Local development only (set in .dev.vars or `--var`, never in wrangler.jsonc). Must be exactly "1". */
  STUDIO_DEV_AUTH_BYPASS?: string;
  /**
   * Local development only: a random secret (at least 24 characters) that the Vite dev proxy adds
   * to requests from loopback clients as `X-Studio-Dev-Token`. Without it the bypass never applies.
   */
  STUDIO_DEV_TOKEN?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
}

export const DEV_TOKEN_HEADER = "X-Studio-Dev-Token";
export const MIN_DEV_TOKEN = 24;

/** Verifies a request's credentials; resolves null when they are absent or invalid. */
export interface AccessVerifier {
  verify(req: Request, env: AuthEnv): Promise<Identity | null>;
}

/** Phase C placeholder: rejects everything. Phase F replaces the body, not the interface. */
export const accessJwtVerifier: AccessVerifier = {
  async verify() {
    return null;
  },
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LOOPBACK_IP = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;
/** Headers a forwarding proxy adds. Their presence means the request did not come straight from loopback. */
const FORWARDED = ["X-Forwarded-For", "Forwarded", "X-Real-IP", "X-Forwarded-Host"];

/** Compare two strings without an early exit on the first differing character. */
function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/**
 * The local dev bypass. ALL of these must hold:
 *   - the env flag is exactly "1" (only in .dev.vars / `--var`, never deployed);
 *   - a dev token of at least MIN_DEV_TOKEN characters is configured, and the request carries it
 *     in `X-Studio-Dev-Token`. This is the part that actually proves the client is on this
 *     machine: `wrangler dev` cannot tell us the socket peer (it fills `CF-Connecting-IP` from a
 *     client-supplied header when one is sent, and `request.cf` is a canned mock), so Host and IP
 *     checks alone are spoofable from the LAN. Only the Vite dev proxy knows the token, and it adds
 *     it only for clients whose socket peer is loopback (studio/app/vite.config.ts);
 *   - the URL host is loopback (a deployed Worker is reached by hostname, never `localhost`);
 *   - no forwarding headers are present, and `CF-Connecting-IP`, if present, is loopback.
 */
export function isDevBypass(req: Request, env: AuthEnv): boolean {
  if (env.STUDIO_DEV_AUTH_BYPASS !== "1") return false;
  const token = env.STUDIO_DEV_TOKEN ?? "";
  if (token.length < MIN_DEV_TOKEN) return false;
  const sent = req.headers.get(DEV_TOKEN_HEADER);
  if (sent === null || !sameSecret(sent, token)) return false;
  let host: string;
  try {
    host = new URL(req.url).hostname;
  } catch {
    return false;
  }
  if (!LOOPBACK_HOSTS.has(host)) return false;
  if (FORWARDED.some((h) => req.headers.has(h))) return false;
  const ip = req.headers.get("CF-Connecting-IP");
  if (ip !== null && !LOOPBACK_IP.test(ip)) return false;
  return true;
}

export async function authenticate(req: Request, env: AuthEnv, verifier: AccessVerifier = accessJwtVerifier): Promise<Identity | null> {
  if (isDevBypass(req, env)) return { email: "dev@localhost", via: "dev-bypass" };
  try {
    return await verifier.verify(req, env);
  } catch {
    return null; // a verifier that throws is a failed verification, never a pass
  }
}

/**
 * CSRF defence in depth on top of the JSON content-type rule: a browser-sent Origin, when present,
 * must be this Worker's own origin.
 */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("Origin");
  if (origin === null) return true;
  try {
    const u = new URL(req.url);
    if (origin === u.origin) return true;
    // Local dev: the Vite proxy forwards from its own localhost port.
    const o = new URL(origin);
    return LOOPBACK_HOSTS.has(o.hostname) && LOOPBACK_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}
