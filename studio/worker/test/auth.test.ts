/**
 * Access JWT verification (src/auth.ts): real RS256 keys generated here, a fake JWKS endpoint, a
 * controllable clock. Every failure must be a generic 401 and every success needs all of: the
 * expected issuer, audience, time window, email and a signature from a key in the team's JWKS.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { harness, type Harness } from "./harness.ts";
import { handle } from "../src/index.ts";
import { ACCESS_JWT_HEADER, DEV_TOKEN_HEADER, JWKS_MIN_REFETCH_MS, JWKS_TTL_MS, MAX_TOKEN_BYTES, accessConfig, createAccessVerifier, isDevBypass, type AuthEnv, type Verifier } from "../src/auth.ts";

const TEAM = "https://example-team.cloudflareaccess.com";
const CERTS = `${TEAM}/cdn-cgi/access/certs`;
const AUD = "4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2";
const EMAIL = "author@example.com";
const ENV: AuthEnv = { TEAM_DOMAIN: TEAM, POLICY_AUD: AUD, ALLOWED_EMAIL: EMAIL };
const HOST = "https://studio.alanjones.dev";

const enc = new TextEncoder();
const b64url = (b: Uint8Array | string) => Buffer.from(typeof b === "string" ? enc.encode(b) : b).toString("base64url");

interface Key {
  kid: string;
  priv: CryptoKey;
  jwk: JsonWebKey & { kid: string };
}

async function makeKey(kid: string): Promise<Key> {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { kid, priv: pair.privateKey, jwk: { kty: "RSA", n: pub.n, e: pub.e, alg: "RS256", use: "sig", kid } };
}

async function sign(key: Key, payload: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
  const head = b64url(JSON.stringify({ alg: "RS256", kid: key.kid, typ: "JWT", ...header }));
  const body = b64url(JSON.stringify(payload));
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.priv, enc.encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
}

let clock = Date.parse("2026-12-14T12:00:00.000Z");
const nowS = () => Math.floor(clock / 1000);
const claims = (over: Record<string, unknown> = {}) => ({ aud: [AUD], email: EMAIL, exp: nowS() + 3600, iat: nowS() - 10, nbf: nowS() - 10, iss: TEAM, type: "app", identity_nonce: "n", sub: "00000000-1111-2222-3333-444444444444", country: "US", ...over });

/** A fake certs endpoint: serves `jwks`, or fails the way `mode` says; counts requests. */
const certs = {
  jwks: { keys: [] as unknown[] } as unknown,
  mode: "ok" as "ok" | "throw" | "500" | "redirect" | "html",
  calls: 0,
  urls: [] as string[],
};
const fakeFetch = (async (input: RequestInfo | URL) => {
  certs.calls++;
  certs.urls.push(String(input));
  if (certs.mode === "throw") throw new TypeError("network down");
  if (certs.mode === "500") return new Response("oops", { status: 500 });
  if (certs.mode === "redirect") return new Response(null, { status: 302, headers: { Location: "https://evil.example/certs" } });
  if (certs.mode === "html") return new Response("<html>login</html>", { status: 200 });
  return new Response(JSON.stringify(certs.jwks), { headers: { "Content-Type": "application/json" } });
}) as typeof fetch;

let k1: Key, k2: Key, other: Key;
let v: Verifier;
let h: Harness;

beforeAll(async () => {
  [k1, k2, other] = await Promise.all([makeKey("kid-one"), makeKey("kid-two"), makeKey("kid-one")]);
  h = await harness();
});
afterAll(async () => {
  await h?.dispose();
});
beforeEach(() => {
  clock = Date.parse("2026-12-14T12:00:00.000Z");
  certs.jwks = { keys: [k1.jwk], public_cert: { kid: k1.kid, cert: "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----" } };
  certs.mode = "ok";
  certs.calls = 0;
  certs.urls = [];
  v = createAccessVerifier({ fetch: fakeFetch, now: () => clock });
});

const reqWith = (token: string | null, extra: Record<string, string> = {}, url = `${HOST}/api/documents`) => new Request(url, { headers: { ...(token === null ? {} : { [ACCESS_JWT_HEADER]: token }), ...extra } });
const verify = (token: string | null, env: AuthEnv = ENV, extra: Record<string, string> = {}) => v.verify(reqWith(token, extra), env);
/** Through the whole Worker: status and body. */
async function api(token: string | null, env: AuthEnv = ENV, extra: Record<string, string> = {}) {
  const r = await handle(reqWith(token, extra), { DB: h.db, MEDIA: h.env.MEDIA, ...env }, { verifier: v });
  return { status: r.status, body: await r.json() };
}
const GENERIC_401 = { error: "unauthenticated", message: "Sign in to use the studio." };

describe("valid tokens", () => {
  it("accepts a token signed by a JWKS key with the right iss, aud, times and email", async () => {
    const t = await sign(k1, claims());
    expect(await verify(t)).toEqual({ email: EMAIL, via: "access" });
    expect((await api(t)).status).toBe(200);
    expect(certs.urls).toEqual([CERTS]); // the pinned team's certs URL, nothing derived from the token
  });

  it("matches the email case-insensitively, and accepts a bare team domain and a string aud", async () => {
    const t = await sign(k1, claims({ email: "Author@Example.COM", aud: AUD }));
    expect(await verify(t, { ...ENV, TEAM_DOMAIN: "example-team.cloudflareaccess.com/", ALLOWED_EMAIL: " AUTHOR@example.com " })).toEqual({ email: EMAIL, via: "access" });
  });

  it("accepts a token for any one of the configured AUD tags (Worker-level app plus hostname app)", async () => {
    const other = "9".repeat(64);
    const env = { ...ENV, POLICY_AUD: `${other}, ${AUD}` };
    expect(await verify(await sign(k1, claims({ aud: [AUD] })), env)).not.toBeNull();
    expect(await verify(await sign(k1, claims({ aud: [other] })), env)).not.toBeNull();
    expect(await verify(await sign(k1, claims({ aud: ["8".repeat(64)] })), env)).toBeNull();
    expect(accessConfig({ ...ENV, POLICY_AUD: `${AUD},` })).toBeNull(); // an empty entry is a typo, not a wildcard
    expect(accessConfig({ ...ENV, POLICY_AUD: Array(5).fill(AUD).join(",") })).toBeNull();
  });

  it("tolerates small clock skew", async () => {
    expect(await verify(await sign(k1, claims({ exp: nowS() - 30 })))).not.toBeNull();
    expect(await verify(await sign(k1, claims({ nbf: nowS() + 30, iat: nowS() + 30 })))).not.toBeNull();
  });

  it("caches the JWKS: many requests, one fetch", async () => {
    const t = await sign(k1, claims());
    for (let i = 0; i < 5; i++) expect(await verify(t)).not.toBeNull();
    expect(certs.calls).toBe(1);
  });
});

describe("claims", () => {
  const cases: [string, Record<string, unknown>, Partial<AuthEnv>?][] = [
    ["wrong aud", { aud: ["0".repeat(64)] }],
    ["aud missing", { aud: undefined }],
    ["aud as a prefix", { aud: [AUD.slice(0, -1)] }],
    ["wrong iss (another team)", { iss: "https://other-team.cloudflareaccess.com" }],
    ["iss with a trailing slash", { iss: `${TEAM}/` }],
    ["iss over http", { iss: TEAM.replace("https", "http") }],
    ["expired", { exp: nowS() - 61 }],
    ["exp missing", { exp: undefined }],
    ["exp not a number", { exp: String(nowS() + 3600) }],
    ["nbf in the future", { nbf: nowS() + 120 }],
    ["iat in the future", { iat: nowS() + 120 }],
    ["wrong email", { email: "someone@example.com" }],
    ["email with extra text", { email: `${EMAIL}.evil.example` }],
    ["no email (service token)", { email: undefined, common_name: "abc.access" }],
    ["email not a string", { email: [EMAIL] }],
    // SEC-08: Unicode case mapping must not fold another mailbox onto the allowed one.
    ["KELVIN SIGN (U+212A) for k", { email: "\u212Aate@example.com" }, { ALLOWED_EMAIL: "kate@example.com" }],
    ["dotted capital I (U+0130) for i", { email: "\u0130nfo@example.com" }, { ALLOWED_EMAIL: "info@example.com" }],
    ["long s (U+017F) for s", { email: "\u017Fam@example.com" }, { ALLOWED_EMAIL: "sam@example.com" }],
    ["fullwidth letters", { email: "\uFF41uthor@example.com" }],
    ["non-ASCII domain", { email: "author@ex\u00E4mple.com" }],
  ];
  for (const [name, over, envOver] of cases as [string, Record<string, unknown>, Partial<AuthEnv>?][]) {
    it(`refuses: ${name}`, async () => {
      const t = await sign(k1, claims(over));
      const env = { ...ENV, ...envOver };
      expect(await verify(t, env)).toBeNull();
      expect(await api(t, env)).toEqual({ status: 401, body: GENERIC_401 });
    });
  }

  it("treats a non-ASCII ALLOWED_EMAIL as a broken config (fail closed)", () => {
    expect(accessConfig({ ...ENV, ALLOWED_EMAIL: "\u212Aate@example.com" })).toBeNull();
  });
});

describe("signatures and algorithms", () => {
  it('refuses alg "none" (with and without a signature part)', async () => {
    const head = b64url(JSON.stringify({ alg: "none", kid: k1.kid }));
    const body = b64url(JSON.stringify(claims()));
    expect(await verify(`${head}.${body}.`)).toBeNull();
    expect(await verify(`${head}.${body}`)).toBeNull();
    const real = (await sign(k1, claims())).split(".")[2];
    expect(await verify(`${head}.${body}.${real}`)).toBeNull();
  });

  it("refuses HS256 signed with the public key as the HMAC secret (algorithm confusion)", async () => {
    const body = b64url(JSON.stringify(claims()));
    for (const secret of [JSON.stringify(k1.jwk), k1.jwk.n!, Buffer.from(k1.jwk.n!, "base64url")]) {
      const head = b64url(JSON.stringify({ alg: "HS256", kid: k1.kid, typ: "JWT" }));
      const key = await crypto.subtle.importKey("raw", typeof secret === "string" ? enc.encode(secret) : secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${head}.${body}`)));
      expect(await verify(`${head}.${body}.${b64url(sig)}`)).toBeNull();
    }
    expect(certs.calls).toBe(0); // refused before any key lookup
  });

  it("refuses other RSA algorithms, a missing kid and critical extensions", async () => {
    expect(await verify(await sign(k1, claims(), { alg: "RS512" }))).toBeNull();
    expect(await verify(await sign(k1, claims(), { alg: "PS256" }))).toBeNull();
    expect(await verify(await sign(k1, claims(), { kid: undefined }))).toBeNull();
    expect(await verify(await sign(k1, claims(), { crit: ["exp"] }))).toBeNull();
    expect(await verify(await sign(k1, claims(), { typ: "at+jwt" }))).toBeNull();
  });

  it("refuses a tampered payload (signature from the original)", async () => {
    const t = await sign(k1, claims({ email: "someone@example.com" }));
    const [head, , sig] = t.split(".");
    const forged = `${head}.${b64url(JSON.stringify(claims()))}.${sig}`;
    expect(await verify(forged)).toBeNull();
    expect(await api(forged)).toEqual({ status: 401, body: GENERIC_401 });
  });

  it("refuses a token signed by another key that claims a trusted kid", async () => {
    expect(await verify(await sign(other, claims()))).toBeNull();
  });

  it("refuses a flipped signature bit, non-base64url text, padding, extra parts and oversized tokens", async () => {
    const t = await sign(k1, claims());
    const [a, b, c] = t.split(".");
    const flipped = Buffer.from(c, "base64url");
    flipped[10] ^= 1;
    expect(await verify(`${a}.${b}.${b64url(flipped)}`)).toBeNull();
    expect(await verify(`${a}.${b}.${c}=`)).toBeNull();
    expect(await verify(`${a}.${b}.${c.replace(/-/g, "+")}x+/`)).toBeNull();
    expect(await verify(`${a}.${b}.${c}.${c}`)).toBeNull();
    expect(await verify(`${a}.${b}.${c}${"A".repeat(MAX_TOKEN_BYTES)}`)).toBeNull();
    expect(await verify("not a token")).toBeNull();
    expect(await verify(`${a}.${b64url("not json")}.${c}`)).toBeNull();
    expect(await verify(`${a}.${b64url("[1,2]")}.${c}`)).toBeNull();
  });
});

describe("JWKS fetching, rotation and failure", () => {
  it("handles key rotation: an unknown kid refetches once and then verifies", async () => {
    expect(await verify(await sign(k1, claims()))).not.toBeNull();
    expect(certs.calls).toBe(1);
    // Cloudflare rotates: the new key appears in the JWKS (the old one stays for a while).
    certs.jwks = { keys: [k1.jwk, k2.jwk] };
    clock += JWKS_MIN_REFETCH_MS;
    expect(await verify(await sign(k2, claims()))).toEqual({ email: EMAIL, via: "access" });
    expect(certs.calls).toBe(2);
    expect(await verify(await sign(k1, claims()))).not.toBeNull();
    expect(certs.calls).toBe(2);
  });

  it("rate-limits refetches for unknown kids (junk tokens cannot hammer the certs URL)", async () => {
    expect(await verify(await sign(k1, claims()))).not.toBeNull();
    clock += JWKS_MIN_REFETCH_MS;
    for (let i = 0; i < 20; i++) expect(await verify(await sign({ ...k2, kid: `junk-${i}` }, claims()))).toBeNull();
    expect(certs.calls).toBe(2);
    clock += JWKS_MIN_REFETCH_MS - 1;
    expect(await verify(await sign({ ...k2, kid: "junk-x" }, claims()))).toBeNull();
    expect(certs.calls).toBe(2);
    clock += 1;
    expect(await verify(await sign({ ...k2, kid: "junk-y" }, claims()))).toBeNull();
    expect(certs.calls).toBe(3);
  });

  for (const mode of ["throw", "500", "redirect", "html"] as const) {
    it(`fails closed when the JWKS fetch fails (${mode})`, async () => {
      certs.mode = mode;
      const t = await sign(k1, claims());
      expect(await verify(t)).toBeNull();
      expect(await api(t)).toEqual({ status: 401, body: GENERIC_401 });
    });
  }

  it("fails closed on a JWKS with no usable keys, and skips keys that are not RS256 signing keys", async () => {
    const t = await sign(k1, claims());
    certs.jwks = { keys: [] };
    expect(await verify(t)).toBeNull();
    v.clearCache();
    certs.jwks = { keys: [{ ...k1.jwk, alg: "RS512" }, { ...k1.jwk, use: "enc" }, { ...k1.jwk, kty: "EC" }, { kid: k1.kid, kty: "RSA", n: "!!", e: "AQAB" }] };
    expect(await verify(t)).toBeNull();
    v.clearCache();
    certs.jwks = "not an object";
    expect(await verify(t)).toBeNull();
  });

  it("after a failed fetch, waits before retrying, then recovers", async () => {
    certs.mode = "throw";
    const t = await sign(k1, claims());
    expect(await verify(t)).toBeNull();
    certs.mode = "ok";
    expect(await verify(t)).toBeNull(); // too soon: no second fetch
    expect(certs.calls).toBe(1);
    clock += JWKS_MIN_REFETCH_MS;
    expect(await verify(t)).not.toBeNull();
    expect(certs.calls).toBe(2);
  });

  it("never uses keys past their TTL, even when the refetch fails", async () => {
    const t0 = await sign(k1, claims());
    expect(await verify(t0)).not.toBeNull();
    clock += JWKS_TTL_MS + 1;
    certs.mode = "500";
    expect(await verify(await sign(k1, claims()))).toBeNull();
    certs.mode = "ok";
    clock += JWKS_MIN_REFETCH_MS;
    expect(await verify(await sign(k1, claims()))).not.toBeNull();
  });

  it("refuses an expired or foreign token without fetching anything", async () => {
    await verify(await sign(k1, claims({ exp: nowS() - 3600 })));
    await verify(await sign(k1, claims({ aud: ["x".repeat(64)] })));
    expect(certs.calls).toBe(0);
  });
});

describe("where the token comes from", () => {
  it("401s with no header", async () => {
    expect(await verify(null)).toBeNull();
    expect(await api(null)).toEqual({ status: 401, body: GENERIC_401 });
  });

  it("does not accept the CF_Authorization cookie (header only)", async () => {
    const t = await sign(k1, claims());
    expect(await api(null, ENV, { Cookie: `CF_Authorization=${t}` })).toEqual({ status: 401, body: GENERIC_401 });
  });

  it("ignores client-sent identity headers", async () => {
    expect(await api(null, ENV, { "Cf-Access-Authenticated-User-Email": EMAIL })).toEqual({ status: 401, body: GENERIC_401 });
  });

  it("checks every path, not only /api (a non-API path that reaches the Worker is authenticated first)", async () => {
    const r = await handle(new Request(`${HOST}/index.html`), { DB: h.db, MEDIA: h.env.MEDIA, ...ENV }, { verifier: v });
    expect(r.status).toBe(401);
    const ok = await handle(new Request(`${HOST}/somewhere`, { headers: { [ACCESS_JWT_HEADER]: await sign(k1, claims()) } }), { DB: h.db, MEDIA: h.env.MEDIA, ...ENV }, { verifier: v });
    expect(ok.status).toBe(404);
  });
});

describe("configuration (fail closed)", () => {
  it("refuses everything when any Access setting is missing or malformed", async () => {
    const t = await sign(k1, claims());
    const bad: AuthEnv[] = [
      {},
      { ...ENV, TEAM_DOMAIN: undefined },
      { ...ENV, TEAM_DOMAIN: "" },
      { ...ENV, POLICY_AUD: undefined },
      { ...ENV, POLICY_AUD: "short" },
      { ...ENV, ALLOWED_EMAIL: undefined },
      { ...ENV, ALLOWED_EMAIL: "*" },
      { ...ENV, ALLOWED_EMAIL: "*@example.com" },
      { ...ENV, ALLOWED_EMAIL: `${EMAIL},someone@example.com` },
      { ...ENV, ALLOWED_EMAIL: `${EMAIL} someone@example.com` },
      { ...ENV, TEAM_DOMAIN: "https://evil.example" },
      { ...ENV, TEAM_DOMAIN: "https://example-team.cloudflareaccess.com.evil.example" },
      { ...ENV, TEAM_DOMAIN: "http://example-team.cloudflareaccess.com" },
      { ...ENV, TEAM_DOMAIN: "https://example-team.cloudflareaccess.com/path" },
    ];
    for (const env of bad) {
      expect(accessConfig(env), JSON.stringify(env)).toBeNull();
      expect(await verify(t, env)).toBeNull();
      expect((await api(t, env)).status).toBe(401);
    }
    expect(certs.calls).toBe(0); // a hostile TEAM_DOMAIN never gets a request
  });
});

describe("the dev bypass cannot apply in production", () => {
  const TOKEN = "dev-token-0123456789abcdef-xyz";
  const dev = { STUDIO_DEV_AUTH_BYPASS: "1", STUDIO_DEV_TOKEN: TOKEN };
  const local = (headers: Record<string, string> = {}) => new Request("http://localhost:8787/api/documents", { headers: { [DEV_TOKEN_HEADER]: TOKEN, ...headers } });

  it("is off without the flag, with a wrong token, or with Access configured", async () => {
    expect(isDevBypass(local(), dev)).toBe(true); // the control
    expect(isDevBypass(local(), { STUDIO_DEV_TOKEN: TOKEN })).toBe(false);
    expect(isDevBypass(local({ [DEV_TOKEN_HEADER]: TOKEN + "x" }), dev)).toBe(false);
    expect(isDevBypass(local(), { ...dev, ...ENV })).toBe(false);
    expect(isDevBypass(local(), { ...dev, TEAM_DOMAIN: TEAM })).toBe(false);
    expect(isDevBypass(local(), { ...dev, POLICY_AUD: AUD })).toBe(false);
    expect(isDevBypass(local(), { ...dev, ALLOWED_EMAIL: EMAIL })).toBe(false);
  });

  it("a deployed config with the dev vars added still needs a valid JWT", async () => {
    const env = { ...dev, ...ENV };
    const r = await handle(local(), { DB: h.db, MEDIA: h.env.MEDIA, ...env }, { verifier: v });
    expect(r.status).toBe(401);
    const r2 = await handle(new Request(`${HOST}/api/documents`, { headers: { [DEV_TOKEN_HEADER]: TOKEN } }), { DB: h.db, MEDIA: h.env.MEDIA, ...env }, { verifier: v });
    expect(r2.status).toBe(401);
  });
});
