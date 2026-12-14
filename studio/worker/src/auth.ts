/**
 * Authentication seam. Every /api request passes through `authenticate` before any handler runs.
 *
 * Fail closed: with no verifier configured and no local dev bypass, every request gets 401.
 * Client-sent identity is never trusted: `Cf-Access-Authenticated-User-Email` and similar headers
 * are ignored; only a verified Access JWT (Phase F) or the localhost-only dev bypass counts.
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
  /** Local development only (set in .dev.vars, never in wrangler.jsonc). Must be exactly "1". */
  STUDIO_DEV_AUTH_BYPASS?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
}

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

/**
 * The dev bypass needs BOTH the env flag AND a loopback request. On Cloudflare, requests are routed
 * by hostname, so a deployed Worker never sees a `localhost` URL; the flag is also never deployed.
 * If Cloudflare reports a connecting IP, it must be loopback too.
 */
export function isDevBypass(req: Request, env: AuthEnv): boolean {
  if (env.STUDIO_DEV_AUTH_BYPASS !== "1") return false;
  let host: string;
  try {
    host = new URL(req.url).hostname;
  } catch {
    return false;
  }
  if (!LOOPBACK_HOSTS.has(host)) return false;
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
