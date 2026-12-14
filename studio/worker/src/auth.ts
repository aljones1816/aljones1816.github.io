/**
 * Authentication. Every request that reaches the Worker passes through `authenticate` before any
 * handler runs (src/index.ts), whatever its path.
 *
 * Production: Cloudflare Access sits in front of the Worker (Worker-level Access plus a self-hosted
 * Access application on studio.alanjones.dev) and adds a signed JWT in `Cf-Access-Jwt-Assertion`.
 * `ctx.access` is NOT available to Workers with static assets, and the edge is not the only way a
 * request could arrive (a misconfigured route, a re-enabled workers.dev URL), so the Worker verifies
 * that JWT itself, by hand with WebCrypto (no `jose`; docs/STUDIO_DECISIONS.md §8):
 *
 *   - compact JWS, strict base64url, at most MAX_TOKEN_BYTES;
 *   - header `alg` exactly "RS256" (never "none", never HMAC) with a `kid`; no `crit`;
 *   - signature verified with crypto.subtle against the team's JWKS
 *     (`https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`), cached in memory for JWKS_TTL_MS;
 *     an unknown `kid` refetches once, at most every JWKS_MIN_REFETCH_MS (key rotation without
 *     letting junk tokens hammer the certs endpoint);
 *   - `iss` exactly `https://<team>.cloudflareaccess.com`; `aud` contains (one of) POLICY_AUD;
 *     `exp`, `nbf`, `iat` checked with CLOCK_SKEW_S of tolerance;
 *   - `email` equal to ALLOWED_EMAIL after trimming and lowercasing; exactly one address is allowed
 *     and identities without an email (service tokens) are refused.
 *
 * Only the header is read, never the `CF_Authorization` cookie: Access always forwards the header to
 * the Worker, and a cookie is something a browser attaches to cross-site requests on its own, so
 * accepting it would only widen the CSRF surface. Client-sent identity headers such as
 * `Cf-Access-Authenticated-User-Email` are ignored.
 *
 * Fail closed: missing or malformed config (TEAM_DOMAIN, POLICY_AUD, ALLOWED_EMAIL), an unreachable
 * JWKS, any parse error or any thrown exception means "no identity", which the API answers with a
 * generic 401. Nothing about why is ever sent to the client.
 *
 * Config: TEAM_DOMAIN and POLICY_AUD are set by Worker-level Access in the dashboard (or by hand);
 * ALLOWED_EMAIL with `wrangler secret put ALLOWED_EMAIL`. None of them is in wrangler.jsonc, which
 * sets `keep_vars` so a deploy never wipes them (see studio/docs/DEPLOY.md).
 *
 * Local development: a token-gated bypass (`isDevBypass`) that needs explicit dev-only vars that are
 * never in wrangler.jsonc, a loopback URL, and no Access config. It cannot apply to a deployed Worker.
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
  /** Access team domain, `https://<team>.cloudflareaccess.com` (a bare `<team>.cloudflareaccess.com` is accepted). */
  TEAM_DOMAIN?: string;
  /**
   * The Access application's AUD tag. Up to MAX_AUDS tags separated by commas when two Access
   * applications cover the studio (Worker-level Access and the self-hosted app on the hostname);
   * a token must carry one of them.
   */
  POLICY_AUD?: string;
  /** The one email address allowed in (a Worker secret). */
  ALLOWED_EMAIL?: string;
}

export const DEV_TOKEN_HEADER = "X-Studio-Dev-Token";
export const ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion";
export const MIN_DEV_TOKEN = 24;

export const MAX_TOKEN_BYTES = 8192;
export const CLOCK_SKEW_S = 60;
export const JWKS_TTL_MS = 60 * 60 * 1000;
export const JWKS_MIN_REFETCH_MS = 30 * 1000;
const JWKS_TIMEOUT_MS = 5000;
const MAX_JWKS_BYTES = 64 * 1024;

/** Verifies a request's credentials; resolves null when they are absent or invalid. */
export interface AccessVerifier {
  verify(req: Request, env: AuthEnv): Promise<Identity | null>;
}

// ------------------------------------------------------------------------------------ config

export interface AccessConfig {
  /** `https://<team>.cloudflareaccess.com`, no trailing slash: the expected `iss`. */
  issuer: string;
  certsUrl: string;
  auds: string[];
  email: string;
}

export const MAX_AUDS = 4;

const TEAM_RE = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const AUD_RE = /^[A-Za-z0-9_-]{16,128}$/;
const EMAIL_RE = /^[^\s@,;<>"'*]+@[^\s@,;<>"'*]+\.[^\s@,;<>"'*]+$/;
/** Printable ASCII only: emails outside it are refused rather than case-folded (SEC-08). */
const ASCII_RE = /^[\x21-\x7e]+$/;

/**
 * Lowercases A-Z only, or returns null for anything non-ASCII. `String.prototype.toLowerCase` maps
 * some non-ASCII characters onto ASCII ones (KELVIN SIGN U+212A becomes "k"; U+0130 becomes "i"
 * plus a combining dot), so a different mailbox could compare equal (REVIEW_SECURITY SEC-08).
 */
export function asciiLowerEmail(value: string): string | null {
  const v = value.trim();
  if (!ASCII_RE.test(v)) return null;
  return v.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/**
 * The Access config, or null when anything is missing or malformed. The team domain must be a
 * `*.cloudflareaccess.com` origin: it decides where keys are fetched from, so a typo or a hostile
 * value must not make the Worker trust some other key server.
 */
export function accessConfig(env: AuthEnv): AccessConfig | null {
  let team = (env.TEAM_DOMAIN ?? "").trim().replace(/[A-Z]/g, (c) => c.toLowerCase()).replace(/\/+$/, "");
  if (team && !team.includes("://")) team = `https://${team}`;
  const auds = (env.POLICY_AUD ?? "").split(",").map((a) => a.trim());
  const email = asciiLowerEmail(env.ALLOWED_EMAIL ?? "") ?? "";
  if (!TEAM_RE.test(team) || auds.length > MAX_AUDS || !auds.every((a) => AUD_RE.test(a)) || !EMAIL_RE.test(email)) return null;
  return { issuer: team, certsUrl: `${team}/cdn-cgi/access/certs`, auds, email };
}

/** True when any part of the Access config is set: then the dev bypass is off, whatever else is set. */
const accessConfigured = (env: AuthEnv) => !!(env.TEAM_DOMAIN || env.POLICY_AUD || env.ALLOWED_EMAIL);

// ---------------------------------------------------------------------------------- base64url

const B64URL_RE = /^[A-Za-z0-9_-]*$/;

/** Strict base64url (no padding, no other characters, no impossible lengths). Null when invalid. */
export function b64urlDecode(s: string): Uint8Array | null {
  if (!B64URL_RE.test(s) || s.length % 4 === 1) return null;
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    return null;
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function jsonPart(s: string): Record<string, unknown> | null {
  const bytes = b64urlDecode(s);
  if (!bytes) return null;
  try {
    const v = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// --------------------------------------------------------------------------------------- JWT

export interface DecodedJwt {
  header: Record<string, unknown> & { alg: "RS256"; kid: string };
  payload: Record<string, unknown>;
  signingInput: Uint8Array;
  signature: Uint8Array;
}

/** Decode a compact JWS strictly. Only RS256 with a `kid` is accepted. Null when anything is off. */
export function decodeJwt(token: string): DecodedJwt | null {
  if (token.length === 0 || token.length > MAX_TOKEN_BYTES) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) return null;
  const header = jsonPart(parts[0]);
  const payload = jsonPart(parts[1]);
  const signature = b64urlDecode(parts[2]);
  if (!header || !payload || !signature) return null;
  if (header.alg !== "RS256") return null;
  if (typeof header.kid !== "string" || header.kid.length === 0 || header.kid.length > 256) return null;
  if (header.typ !== undefined && header.typ !== "JWT") return null;
  if (header.crit !== undefined) return null; // no extensions are understood, so none may be critical
  if (signature.byteLength < 256 || signature.byteLength > 1024) return null; // RSA 2048–8192 bits
  return { header: header as DecodedJwt["header"], payload, signingInput: new TextEncoder().encode(`${parts[0]}.${parts[1]}`), signature };
}

/** Check the registered claims and the email; returns the (lowercased) email, or null. */
export function checkClaims(payload: Record<string, unknown>, cfg: AccessConfig, nowMs: number): string | null {
  const now = Math.floor(nowMs / 1000);
  if (payload.iss !== cfg.issuer) return null;
  const aud = payload.aud;
  const auds = typeof aud === "string" ? [aud] : Array.isArray(aud) ? aud : [];
  if (!auds.some((a) => typeof a === "string" && cfg.auds.includes(a))) return null;
  const { exp, nbf, iat } = payload;
  if (typeof exp !== "number" || !Number.isFinite(exp) || now >= exp + CLOCK_SKEW_S) return null;
  if (nbf !== undefined && (typeof nbf !== "number" || !Number.isFinite(nbf) || now + CLOCK_SKEW_S < nbf)) return null;
  if (iat !== undefined && (typeof iat !== "number" || !Number.isFinite(iat) || now + CLOCK_SKEW_S < iat)) return null;
  if (typeof payload.email !== "string") return null;
  const email = asciiLowerEmail(payload.email);
  return email !== null && email === cfg.email ? email : null;
}

// -------------------------------------------------------------------------------------- JWKS

interface KeySet {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}

const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

async function importJwks(body: unknown): Promise<Map<string, CryptoKey>> {
  const out = new Map<string, CryptoKey>();
  const keys = (body as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) return out;
  for (const k of keys as Record<string, unknown>[]) {
    if (!k || typeof k !== "object") continue;
    if (k.kty !== "RSA" || typeof k.kid !== "string" || typeof k.n !== "string" || typeof k.e !== "string") continue;
    if (k.alg !== undefined && k.alg !== "RS256") continue;
    if (k.use !== undefined && k.use !== "sig") continue;
    try {
      const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: k.n, e: k.e, alg: "RS256", ext: true }, RSA, false, ["verify"]);
      out.set(k.kid, key);
    } catch {
      /* a malformed key is skipped, never trusted */
    }
  }
  return out;
}

export interface VerifierOptions {
  /** fetch for the certs URL (tests serve a fake JWKS). */
  fetch?: typeof fetch;
  now?: () => number;
}

export type Verifier = AccessVerifier & { clearCache(): void };

/**
 * An Access JWT verifier with its own JWKS cache. The default instance (`accessJwtVerifier`) lives
 * for the isolate; tests make their own with a fake fetch and clock.
 */
export function createAccessVerifier(opts: VerifierOptions = {}): Verifier {
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const now = opts.now ?? Date.now;
  const cache = new Map<string, KeySet>();
  const lastAttempt = new Map<string, number>();
  const inflight = new Map<string, Promise<KeySet | null>>();

  async function load(url: string): Promise<KeySet | null> {
    lastAttempt.set(url, now());
    try {
      const res = await doFetch(url, { headers: { Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(JWKS_TIMEOUT_MS) });
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      const text = await res.text();
      if (text.length > MAX_JWKS_BYTES) return null;
      const keys = await importJwks(JSON.parse(text));
      if (keys.size === 0) return null;
      const set = { keys, fetchedAt: now() };
      cache.set(url, set);
      return set;
    } catch {
      return null;
    }
  }

  function refresh(url: string): Promise<KeySet | null> {
    let p = inflight.get(url);
    if (!p) {
      p = load(url).finally(() => inflight.delete(url));
      inflight.set(url, p);
    }
    return p;
  }

  async function keyFor(url: string, kid: string): Promise<CryptoKey | null> {
    let set = cache.get(url);
    if (set && now() - set.fetchedAt > JWKS_TTL_MS) {
      cache.delete(url); // expired keys are never used, even if the refetch fails
      set = undefined;
    }
    const mayFetch = inflight.has(url) || now() - (lastAttempt.get(url) ?? -Infinity) >= JWKS_MIN_REFETCH_MS;
    if (!set) {
      if (!mayFetch) return null; // the last fetch failed moments ago: fail closed, do not hammer
      set = (await refresh(url)) ?? undefined;
    } else if (!set.keys.has(kid) && mayFetch) {
      set = (await refresh(url)) ?? set; // unknown kid: the keys may have rotated; refetch once
    }
    return set?.keys.get(kid) ?? null;
  }

  return {
    clearCache() {
      cache.clear();
      lastAttempt.clear();
    },
    async verify(req, env) {
      const cfg = accessConfig(env);
      if (!cfg) return null;
      const token = req.headers.get(ACCESS_JWT_HEADER);
      if (!token) return null;
      const jwt = decodeJwt(token.trim());
      if (!jwt) return null;
      // Claims first (cheap, and no network for an expired or foreign token), then the signature.
      const email = checkClaims(jwt.payload, cfg, now());
      if (!email) return null;
      const key = await keyFor(cfg.certsUrl, jwt.header.kid);
      if (!key) return null;
      const ok = await crypto.subtle.verify(RSA, key, jwt.signature, jwt.signingInput);
      return ok ? { email, via: "access" } : null;
    },
  };
}

/** The production verifier: one JWKS cache per isolate. */
export const accessJwtVerifier: AccessVerifier = createAccessVerifier();

// ------------------------------------------------------------------------- local dev bypass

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
 *   - the env flag is exactly "1" (only in .dev.vars / `--var`, never in wrangler.jsonc; a test
 *     asserts that);
 *   - no Access config is present (a deployed studio has TEAM_DOMAIN, POLICY_AUD and ALLOWED_EMAIL,
 *     so the bypass is off there even if someone added the flag in the dashboard);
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
  if (accessConfigured(env)) return false;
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

// --------------------------------------------------------------------------------------- CSRF

/**
 * Cross-site request refusal for every API request. `Sec-Fetch-Site` (sent by every current
 * browser) must be `same-origin` or `none` (typed URL, bookmark) when present. `same-site` is
 * refused too: alanjones.dev and studio.alanjones.dev are the same site, and an injection on any
 * sibling subdomain must not be able to drive the studio with Alan's Access cookie.
 */
export function crossSite(req: Request): boolean {
  const s = req.headers.get("Sec-Fetch-Site");
  return s !== null && s !== "same-origin" && s !== "none";
}

/**
 * CSRF check for state-changing requests: the browser-sent `Origin` must be present and be this
 * Worker's own origin. Browsers send `Origin` on every non-GET/HEAD request, same-origin ones
 * included, so a missing Origin means a non-browser client (which cannot carry Alan's cookies
 * anyway) or a very old browser, and is refused. Together with JSON-only bodies on every write that
 * has a body (a cross-site form cannot send application/json without a preflight, which this API
 * never answers), this closes form-POST and fetch-based CSRF.
 */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("Origin");
  if (origin === null) return false;
  try {
    const u = new URL(req.url);
    if (origin === u.origin) return true;
    // Local dev: the Vite proxy forwards from its own localhost port.
    const o = new URL(origin);
    return LOOPBACK_HOSTS.has(o.hostname) && LOOPBACK_HOSTS.has(u.hostname) && (o.protocol === "http:" || o.protocol === "https:");
  } catch {
    return false;
  }
}
