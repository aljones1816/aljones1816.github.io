/**
 * Phase F independent security review: PoC and verification tests.
 *
 *   cd studio && npx vitest run --config review/security/vitest.config.ts
 *
 * Deliberately NOT part of `npm test`. Tests named "SEC-xx" assert the SECURE behaviour, so they
 * FAIL on commit 169a8c6 to demonstrate the finding (studio/docs/REVIEW_SECURITY.md). Tests named
 * "sound:" pass and record what was verified to hold.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { harness, type Harness } from "../../worker/test/harness.ts";
import { png, exifWithGps } from "../../worker/test/images.ts";
import { createAccessVerifier, type AuthEnv } from "../../worker/src/auth.ts";
import { inspect, hasPrivateMetadata } from "../../worker/src/imagemeta.ts";
import { derive } from "../../worker/src/derive.ts";
import { renderMarkdown, sanitizeHtml } from "../../packages/render/src/index.ts";
import { publishChecks } from "../../app/src/api/plan.ts";

// ------------------------------------------------------------------ renderer / public-site XSS

describe("public-site HTML (renderer used by astro.config.mjs)", () => {
  it("SEC-01: an inline-HTML attribute cannot smuggle a placeholder that expands to rendered Markdown", async () => {
    const { html } = await renderMarkdown(`Hello \\" onerror=alert(1) x=\\" <img src="/nope.png" alt="&#1;0&#2;">`);
    // Vulnerable output: <img src="/nope.png" alt="Hello " onerror=alert(1) x=" ">
    expect(html).not.toMatch(/<img[^>]*\sonerror=/i);
  });

  it("SEC-01: the sanitizer itself lets U+0001/U+0002 through attribute values (root cause)", () => {
    const { html } = sanitizeHtml(`<span title="&#1;0&#2;">x</span>`, { placeholders: true });
    expect(html).not.toContain("\u0001");
  });

  it("SEC-02: component attributes are escaped even when they fail validation", async () => {
    for (const src of [
      `:::figure{layout='" onmouseover="alert(1)'}\n![a](/x.png)\n:::`,
      `:::gallery{layout='"><img src=x onerror=alert(1)>'}\n![a](/x.png) ![b](/y.png)\n:::`,
      `::terrain{study=a layout='"><script>alert(1)</script>'}`,
      `:::compare{layout='"><script>alert(1)</script>'}\n![a](/x.png) ![b](/y.png)\n:::`,
    ]) {
      const { html } = await renderMarkdown(src);
      expect(html, src).not.toMatch(/<script>|\sonerror=|\sonmouseover=/i);
    }
  });

  it("sound: link/image URL schemes are filtered (javascript:, data:, vbscript:, entity/whitespace tricks)", async () => {
    const { html } = await renderMarkdown(
      "[a](javascript:alert(1)) [b](JAVASCRIPT:alert(1)) [c](vbscript:x) [d](data:text/html,x) ![e](data:image/png;base64,AA) [f](&#106;avascript:alert(1)) [g](<javascript:alert(1)>)",
    );
    expect(html).not.toMatch(/href="\s*(javascript|vbscript|data):/i);
    expect(html).not.toMatch(/src="\s*data:/i);
    expect(html).not.toMatch(/href="&#/);
  });

  it("sound: raw HTML in sanitized collections loses scripts, handlers, styles and unsafe URLs", async () => {
    const { html } = await renderMarkdown(`<div onclick="x" style="position:fixed"><script>alert(1)</script><a href="javascript:alert(1)">x</a><iframe src="https://e"></iframe><svg onload=alert(1)></svg><img src=x onerror=alert(1)></div>`);
    expect(html).not.toMatch(/onclick|style=|<script|javascript:|<iframe|<svg|onerror/i);
  });
});

// ------------------------------------------------------------------ studio publish gate (client)

describe("studio publish gate (publishChecks, what enables the Publish button)", () => {
  const gate = (collection: "projects" | "notes", source: string) => publishChecks({ id: "d", collection, slug: "x", source, publishedSource: null }, [], {});

  it("SEC-04: frontmatter link hrefs with javascript: are refused (the site renders links[].href verbatim)", () => {
    const source = `---\ntitle: "x"\ndescription: "x"\ncategory: "Software"\nstatus: "active"\nlinks:\n  - label: "Source"\n    href: "javascript:alert(document.domain)"\n---\n\nBody.\n`;
    expect(gate("projects", source).some((c) => c.level === "error")).toBe(true);
  });

  it("SEC-05: HTML comments and [Draft…] placeholders, committed verbatim to the PUBLIC repository, are at least flagged", () => {
    const source = `---\ntitle: "x"\ndescription: "x"\ndate: 2026-12-14\n---\n\nPublic text.\n\n<!-- private: ask Sam about the contract figures -->\n\n[Draft: unpublished findings go here]\n`;
    const checks = gate("notes", source);
    expect(checks.some((c) => /comment|draft|private|repository/i.test(c.message))).toBe(true);
  });
});

// ------------------------------------------------------------- Worker: publish has no server gate

describe("Worker publish pipeline", () => {
  let h: Harness;
  beforeAll(async () => {
    // GitHub "configured" with a dead loopback API: prepare never talks to GitHub.
    h = await harness({}, { GITHUB_TOKEN: "dummy", GITHUB_REPO: "owner/repo", GITHUB_API_URL: "http://127.0.0.1:9" });
  });
  afterAll(async () => h?.dispose());
  beforeEach(async () => h.reset());

  it("SEC-02/03: prepare refuses a document whose body fails the renderer's validation (server-side gate)", async () => {
    const source = `---\ntitle: "x"\ndescription: "x"\ndate: 2026-12-14\n---\n\n:::figure{layout='"><img src=x onerror=alert(1)>'}\n![a](/x.png)\n:::\n`;
    const c = await h.call("POST", "/api/documents", { id: "doc1", collection: "notes", slug: "xss", source });
    expect(c.status).toBe(201);
    const p = await h.call("POST", "/api/documents/doc1/publish/prepare", { publishId: "pub1", baseVersion: 1, kind: "publish" });
    // Today: 200 and a plan that writes this Markdown to src/content/notes/xss.md.
    expect(p.status).not.toBe(200);
  });

  it("SEC-03: a `pages` document with <script> is not publishable as-is (site renders pages raw)", async () => {
    const source = `---\ntitle: "x"\ndescription: "x"\n---\n\n<script>alert(document.domain)</script>\n`;
    await h.call("POST", "/api/documents", { id: "doc2", collection: "pages", slug: "colophon-x", source });
    const p = await h.call("POST", "/api/documents/doc2/publish/prepare", { publishId: "pub2", baseVersion: 1, kind: "publish" });
    expect(p.status).not.toBe(200);
  });

  it("sound: commit-tree paths come only from validated collection/slug and hex media ids", async () => {
    for (const slug of ["../x", ".github/workflows/x", "a/b", "A", "x.md", "%2e%2e", "-a", "a--b"]) {
      const r = await h.call("POST", "/api/documents", { id: `d${Math.random().toString(36).slice(2)}`, collection: "notes", slug, source: "x" });
      expect(r.status, slug).toBe(400);
    }
    const r = await h.call("POST", "/api/documents", { id: "d9", collection: "../../.github", source: "x" });
    expect(r.status).toBe(400);
  });
});

// ---------------------------------------------------------------------- media metadata checks

describe("public derivative metadata check (imagemeta)", () => {
  it("SEC-06: bytes after PNG IEND (here: a TIFF/EXIF block with a GPS IFD) are detected", () => {
    const clean = png(20, 10);
    const payload = exifWithGps();
    const smuggled = new Uint8Array([...clean, ...payload]);
    const r = inspect(smuggled);
    expect(r.malformed || hasPrivateMetadata(r)).toBe(true);
  });

  it("SEC-06: unknown ancillary PNG chunks (private payload) are refused in public derivatives", () => {
    const clean = png(20, 10);
    // Insert a private chunk "prVt" right after IHDR (8 sig + 25 IHDR bytes).
    const data = new TextEncoder().encode("lat=44.35,lon=-68.21 owner=private");
    const chunk = new Uint8Array(12 + data.length);
    new DataView(chunk.buffer).setUint32(0, data.length);
    chunk.set(new TextEncoder().encode("prVt"), 4);
    chunk.set(data, 8);
    const out = new Uint8Array([...clean.slice(0, 33), ...chunk, ...clean.slice(33)]);
    const r = inspect(out);
    expect(r.malformed || hasPrivateMetadata(r)).toBe(true);
  });
});

// ---------------------------------------------------------------------------- CPU (Free plan)

describe("save-path CPU on Workers Free (10 ms)", () => {
  it("SEC-07: derive() on a 60 KB source stays well under 10 ms", () => {
    const src = "---\ntitle: x\n---\n\n" + "](".repeat(30_000);
    const t = performance.now();
    derive(src);
    const ms = performance.now() - t;
    expect(ms).toBeLessThan(10); // ~600 ms in Node: quadratic regex in wordCount
  });
});

// ------------------------------------------------------------------------ Access JWT verifier

const TEAM = "https://example-team.cloudflareaccess.com";
const AUD = "4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2";
const EMAIL = "kate@example.com";
const ENV: AuthEnv = { TEAM_DOMAIN: TEAM, POLICY_AUD: AUD, ALLOWED_EMAIL: EMAIL };
const enc = new TextEncoder();
const b64url = (b: Uint8Array | string) => Buffer.from(typeof b === "string" ? enc.encode(b) : b).toString("base64url");

describe("Access JWT verification", () => {
  let priv: CryptoKey;
  let jwk: JsonWebKey;
  let hmacSecretFromN: Uint8Array;
  const now = Date.parse("2026-12-14T12:00:00Z");
  const s = Math.floor(now / 1000);
  let fetches = 0;
  const fakeFetch = (async () => {
    fetches++;
    return new Response(JSON.stringify({ keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] }));
  }) as unknown as typeof fetch;
  const claims = (o: Record<string, unknown> = {}) => ({ aud: [AUD], iss: TEAM, email: EMAIL, exp: s + 600, iat: s - 5, nbf: s - 5, ...o });
  async function rs(payload: object, header: object = {}) {
    const hd = b64url(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT", ...header }));
    const bd = b64url(JSON.stringify(payload));
    const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", priv, enc.encode(`${hd}.${bd}`)));
    return `${hd}.${bd}.${b64url(sig)}`;
  }
  const req = (token: string, extra: Record<string, string> = {}) => new Request("https://studio.alanjones.dev/api/documents", { headers: { "Cf-Access-Jwt-Assertion": token, ...extra } });

  beforeAll(async () => {
    const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    priv = pair.privateKey;
    jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
    hmacSecretFromN = enc.encode(JSON.stringify(jwk));
  });

  it("sound: a correct token passes; alg none/HS256 (keyed with the public JWK)/PS256, wrong iss/aud, expiry, and forged signatures all fail", async () => {
    const v = createAccessVerifier({ fetch: fakeFetch, now: () => now });
    expect(await v.verify(req(await rs(claims())), ENV)).toEqual({ email: EMAIL, via: "access" });
    const good = await rs(claims());
    const [, body] = good.split(".");
    const none = `${b64url(JSON.stringify({ alg: "none", kid: "k1" }))}.${body}.`;
    const hk = await crypto.subtle.importKey("raw", hmacSecretFromN, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const hsHead = b64url(JSON.stringify({ alg: "HS256", kid: "k1", typ: "JWT" }));
    const hs = `${hsHead}.${body}.${b64url(new Uint8Array(await crypto.subtle.sign("HMAC", hk, enc.encode(`${hsHead}.${body}`))))}`;
    const bad = [
      none,
      hs,
      await rs(claims(), { alg: "PS256" }),
      await rs(claims(), { kid: "../../evil" }),
      await rs(claims(), { crit: ["exp"] }),
      await rs(claims({ iss: TEAM + "/" })),
      await rs(claims({ iss: "https://evil.cloudflareaccess.com" })),
      await rs(claims({ aud: ["other-audience-0000000000"] })),
      await rs(claims({ aud: [[AUD]] })),
      await rs(claims({ exp: s - 61 })),
      await rs(claims({ exp: undefined })),
      await rs(claims({ nbf: s + 120 })),
      await rs(claims({ email: [EMAIL] })),
      await rs(claims({ email: "kate@example.com.evil.com" })),
      await rs(claims({ email: undefined })),
      good.slice(0, -4) + "AAAA",
      `${good}, ${good}`, // duplicate header joined by fetch
      good.replace(/\./, ".."),
    ];
    for (const t of bad) expect(await v.verify(req(t), ENV), t.slice(0, 60)).toBeNull();
  });

  it("sound: identity headers and the CF_Authorization cookie are ignored; unknown kids refetch at most once per 30 s", async () => {
    const v = createAccessVerifier({ fetch: fakeFetch, now: () => now });
    const r = new Request("https://studio.alanjones.dev/api/x", { headers: { "Cf-Access-Authenticated-User-Email": EMAIL, Cookie: `CF_Authorization=${await rs(claims())}` } });
    expect(await v.verify(r, ENV)).toBeNull();
    fetches = 0;
    for (let i = 0; i < 20; i++) await v.verify(req(await rs(claims(), { kid: `junk${i}` })), ENV);
    expect(fetches).toBeLessThanOrEqual(1);
  });

  it("SEC-08: the email match is not loosened by Unicode case mapping (KELVIN SIGN U+212A lowercases to 'k')", async () => {
    const v = createAccessVerifier({ fetch: fakeFetch, now: () => now });
    // A different identity ("Kate@example.com" is not the same mailbox) passes the Worker's check.
    expect(await v.verify(req(await rs(claims({ email: "Kate@example.com" }))), ENV)).toBeNull();
  });
});
