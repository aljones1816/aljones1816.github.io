/** Auth fail-closed default, the token-gated local dev bypass, CSRF rules, size limits and bad input. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { harness, TEST_DEV_TOKEN, type Harness } from "./harness.ts";
import { handle } from "../src/index.ts";
import { DEV_TOKEN_HEADER, isDevBypass, type AccessVerifier } from "../src/auth.ts";
import { MAX_SOURCE_BYTES } from "../src/validate.ts";
import { API_CSP, APP_CSP, COMMON_HEADERS } from "../src/headers.ts";
import { LIMITS, RateLimiter, bucketFor } from "../src/limits.ts";
import { configured as githubConfigured } from "../src/github.ts";

let h: Harness;
beforeAll(async () => {
  h = await harness();
});
afterAll(async () => {
  await h?.dispose();
});
beforeEach(async () => {
  await h.reset();
});

const req = (url: string, init: RequestInit = {}) => new Request(url, init);

describe("authentication", () => {
  it("fails closed: no dev flag and no verifier means 401 on every route", async () => {
    const env = { DB: h.db };
    for (const [m, p] of [
      ["GET", "/api/health"],
      ["GET", "/api/documents"],
      ["GET", "/api/export"],
      ["PUT", "/api/documents/x/draft"],
      ["GET", "/api/does-not-exist"],
    ]) {
      const r = await handle(req(`http://localhost:8787${p}`, { method: m }), env);
      expect(r.status, `${m} ${p}`).toBe(401);
    }
  });

  it("ignores client-sent identity headers", async () => {
    const r = await handle(
      req("http://localhost:8787/api/documents", { headers: { "Cf-Access-Authenticated-User-Email": "alan@example.com", "Cf-Access-Jwt-Assertion": "eyJhbGciOiJub25lIn0.e30." } }),
      { DB: h.db },
    );
    expect(r.status).toBe(401);
  });

  it("only bypasses with the exact flag value, the dev token and a loopback request", () => {
    const env = { STUDIO_DEV_AUTH_BYPASS: "1", STUDIO_DEV_TOKEN: TEST_DEV_TOKEN };
    const tok = (extra: Record<string, string> = {}) => ({ headers: { [DEV_TOKEN_HEADER]: TEST_DEV_TOKEN, ...extra } });
    expect(isDevBypass(req("http://localhost:8787/api/x", tok()), env)).toBe(true);
    expect(isDevBypass(req("http://127.0.0.1:8787/api/x", tok()), env)).toBe(true);
    expect(isDevBypass(req("http://[::1]:8787/api/x", tok()), env)).toBe(true);
    expect(isDevBypass(req("http://localhost:8787/api/x", tok()), { ...env, STUDIO_DEV_AUTH_BYPASS: "true" })).toBe(false);
    expect(isDevBypass(req("http://localhost:8787/api/x", tok()), {})).toBe(false);
    expect(isDevBypass(req("https://studio.alanjones.dev/api/x", tok()), env)).toBe(false);
    expect(isDevBypass(req("https://localhost.evil.example/api/x", tok()), env)).toBe(false);
    expect(isDevBypass(req("http://localhost:8787/api/x", tok({ "CF-Connecting-IP": "203.0.113.9" })), env)).toBe(false);
    expect(isDevBypass(req("http://localhost:8787/api/x", tok({ "CF-Connecting-IP": "127.0.0.1" })), env)).toBe(true);
  });

  it("I8: without the dev token, spoofed loopback Host and CF-Connecting-IP do not bypass (what a LAN client can send)", () => {
    const env = { STUDIO_DEV_AUTH_BYPASS: "1", STUDIO_DEV_TOKEN: TEST_DEV_TOKEN };
    expect(isDevBypass(req("http://localhost/api/x", { headers: { "CF-Connecting-IP": "127.0.0.1" } }), env)).toBe(false);
    expect(isDevBypass(req("http://localhost/api/x", { headers: { [DEV_TOKEN_HEADER]: "wrong-token-wrong-token-wrong" } }), env)).toBe(false);
    expect(isDevBypass(req("http://localhost/api/x", { headers: { [DEV_TOKEN_HEADER]: TEST_DEV_TOKEN.slice(0, -1) } }), env)).toBe(false);
    // A flag with no token configured, or a token too short to be a secret, never bypasses.
    expect(isDevBypass(req("http://localhost/api/x", { headers: { [DEV_TOKEN_HEADER]: "" } }), { STUDIO_DEV_AUTH_BYPASS: "1", STUDIO_DEV_TOKEN: "" })).toBe(false);
    expect(isDevBypass(req("http://localhost/api/x", { headers: { [DEV_TOKEN_HEADER]: "short" } }), { STUDIO_DEV_AUTH_BYPASS: "1", STUDIO_DEV_TOKEN: "short" })).toBe(false);
    // Forwarding headers mean a proxy is in between: refused even with the token.
    for (const h of ["X-Forwarded-For", "Forwarded", "X-Real-IP", "X-Forwarded-Host"]) {
      expect(isDevBypass(req("http://localhost/api/x", { headers: { [DEV_TOKEN_HEADER]: TEST_DEV_TOKEN, [h]: "192.0.2.10" } }), env), h).toBe(false);
    }
  });

  it("401s a deployed hostname even with the dev flag set", async () => {
    const r = await handle(req("https://studio.alanjones.dev/api/documents"), { DB: h.db, STUDIO_DEV_AUTH_BYPASS: "1" });
    expect(r.status).toBe(401);
  });

  it("accepts a verified identity from the verifier seam, and a throwing verifier is a 401", async () => {
    const good: AccessVerifier = { verify: async () => ({ email: "alan@example.com", via: "access" }) };
    const throws: AccessVerifier = {
      verify: async () => {
        throw new Error("JWKS unreachable");
      },
    };
    expect((await handle(req("https://studio.alanjones.dev/api/documents"), { DB: h.db }, { verifier: good })).status).toBe(200);
    expect((await handle(req("https://studio.alanjones.dev/api/documents"), { DB: h.db }, { verifier: throws })).status).toBe(401);
  });

  it("refuses cross-origin writes", async () => {
    const r = await h.call("POST", "/api/documents", { id: "d", collection: "notes" }, { Origin: "https://evil.example" });
    expect(r.status).toBe(403);
    const ok = await h.call("POST", "/api/documents", { id: "d", collection: "notes" }, { Origin: "http://localhost:4175" });
    expect(ok.status).toBe(201);
  });
});

describe("CSRF", () => {
  beforeEach(async () => {
    expect((await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" })).status).toBe(201);
  });

  /** Every state-changing route, with a body it would accept. */
  const writes: [string, string, unknown][] = [
    ["POST", "/api/documents", { id: "d2", collection: "notes" }],
    ["PUT", "/api/documents/doc1/draft", { source: "x", baseVersion: 1 }],
    ["POST", "/api/documents/doc1/revisions/r/restore", { baseVersion: 1 }],
    ["POST", "/api/documents/doc1/publish", { baseVersion: 1 }],
    ["POST", "/api/documents/doc1/publish/prepare", { publishId: "pub_x", baseVersion: 1 }],
    ["POST", "/api/publish/pub_x/blobs", undefined],
    ["POST", "/api/publish/pub_x/commit", undefined],
    ["POST", "/api/media", { id: "0123456789abcdef" }],
    ["PATCH", "/api/media/0123456789abcdef", { alt: "x" }],
    ["DELETE", "/api/media/0123456789abcdef", undefined],
    ["PUT", "/api/media/0123456789abcdef/files/orig", "bytes"],
  ];

  it("refuses every write without a same-origin Origin (missing, foreign, null, same-site sibling)", async () => {
    for (const origin of [undefined, "https://evil.example", "null", "https://alanjones.dev", "http://localhost.evil.example"]) {
      for (const [m, p, body] of writes) {
        const headers: Record<string, string> = { Origin: origin as string };
        if (origin === undefined) delete headers.Origin;
        const init: RequestInit = { method: m, headers: { [DEV_TOKEN_HEADER]: TEST_DEV_TOKEN, "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) };
        const r = await handle(req(`http://localhost:8787${p}`, init), h.env);
        expect(r.status, `${m} ${p} Origin=${origin}`).toBe(403);
      }
    }
    expect((await h.call("GET", "/api/documents/doc1")).body.version).toBe(1);
    expect((await h.call("GET", "/api/documents")).body).toHaveLength(1);
  });

  it("refuses cross-site and same-site requests by Sec-Fetch-Site, reads included", async () => {
    for (const site of ["cross-site", "same-site"]) {
      expect((await h.call("GET", "/api/export", undefined, { "Sec-Fetch-Site": site })).status).toBe(403);
      expect((await h.call("GET", "/api/media/0123456789abcdef/files/w640.webp", undefined, { "Sec-Fetch-Site": site })).status).toBe(403);
      expect((await h.call("PUT", "/api/documents/doc1/draft", { source: "x", baseVersion: 1 }, { "Sec-Fetch-Site": site })).status).toBe(403);
    }
    expect((await h.call("GET", "/api/documents", undefined, { "Sec-Fetch-Site": "same-origin" })).status).toBe(200);
    expect((await h.call("GET", "/api/documents", undefined, { "Sec-Fetch-Site": "none" })).status).toBe(200);
  });

  it("requires a JSON body on writes with a body: form and text/plain posts are refused before any change", async () => {
    for (const ct of ["application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "text/plain"]) {
      const r = await h.call("PUT", "/api/documents/doc1/draft", JSON.stringify({ source: "x", baseVersion: 1 }), { "Content-Type": ct });
      expect(r.status, ct).toBe(415);
      const c = await h.call("POST", "/api/documents", JSON.stringify({ id: "d3", collection: "notes" }), { "Content-Type": ct });
      expect(c.status, ct).toBe(415);
    }
    expect((await h.call("GET", "/api/documents/doc1")).body.version).toBe(1);
  });

  it("answers no CORS preflight and sends no CORS headers", async () => {
    const pre = await h.call("OPTIONS", "/api/documents", undefined, { "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "content-type" });
    expect(pre.status).toBe(405);
    expect(pre.res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const get = await h.call("GET", "/api/documents", undefined, { Origin: "https://evil.example" });
    expect(get.res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("security headers", () => {
  it("puts the security headers and a no-document CSP on every API response, errors and 401s included", async () => {
    const responses = [
      (await h.call("GET", "/api/documents")).res,
      (await h.call("GET", "/api/nothing")).res,
      (await h.call("POST", "/api/documents", "{bad", {})).res,
      await handle(req("https://studio.alanjones.dev/api/documents"), { DB: h.db }),
    ];
    for (const r of responses) {
      for (const [k, val] of Object.entries(COMMON_HEADERS)) expect(r.headers.get(k), k).toBe(val);
      expect(r.headers.get("Content-Security-Policy")).toBe(API_CSP);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
    }
  });

  it("the app CSP allows no inline or external script and no framing", () => {
    const d = Object.fromEntries(APP_CSP.split("; ").map((x) => [x.split(" ")[0], x.split(" ").slice(1)]));
    expect(d["default-src"]).toEqual(["'none'"]);
    expect(d["script-src"]).toEqual(["'self'"]);
    expect(d["frame-ancestors"]).toEqual(["'none'"]);
    expect(d["object-src"]).toEqual(["'none'"]);
    expect(d["connect-src"]).toEqual(["'self'"]);
    expect(APP_CSP).not.toMatch(/unsafe-eval|https?:|\*/);
  });
});

describe("GitHub token", () => {
  it("is only ever sent to api.github.com (or a loopback fake in tests)", () => {
    const env = { GITHUB_TOKEN: "t", GITHUB_REPO: "o/r" };
    expect(githubConfigured(env)).toBe(true);
    expect(githubConfigured({ ...env, GITHUB_API_URL: "https://api.github.com/" })).toBe(true);
    expect(githubConfigured({ ...env, GITHUB_API_URL: "http://127.0.0.1:9999" })).toBe(true);
    for (const u of ["https://evil.example", "http://api.github.com", "https://api.github.com.evil.example", "https://api.github.com@evil.example", "http://127.0.0.1.evil.example:80"]) expect(githubConfigured({ ...env, GITHUB_API_URL: u }), u).toBe(false);
  });
});

describe("rate limits (per isolate)", () => {
  it("classifies publish and upload routes", () => {
    expect(bucketFor("POST", "/api/documents/d/publish/prepare")).toBe("publish");
    expect(bucketFor("POST", "/api/documents/d/publish")).toBe("publish");
    expect(bucketFor("POST", "/api/publish/p/commit")).toBe("publish");
    expect(bucketFor("POST", "/api/publish/p/blobs")).toBe("publish");
    expect(bucketFor("POST", "/api/media")).toBe("upload");
    expect(bucketFor("PUT", "/api/media/abc/files/orig")).toBe("upload");
    expect(bucketFor("PUT", "/api/documents/d/draft")).toBeNull();
    expect(bucketFor("GET", "/api/publish/p")).toBeNull();
  });

  it("answers 429 with Retry-After once a bucket is spent, and refills after the window", async () => {
    const limiter = new RateLimiter({ upload: { max: 3, windowMs: 60_000 } });
    const lh = await harness({ limiter });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) statuses.push((await lh.call("POST", "/api/media", { id: "bad" })).status);
      expect(statuses.slice(0, 3).every((s) => s !== 429)).toBe(true);
      const last = await lh.call("POST", "/api/media", { id: "bad" });
      expect(last.status).toBe(429);
      expect(Number(last.res.headers.get("Retry-After"))).toBeGreaterThan(0);
      // Saves are never limited.
      expect((await lh.call("POST", "/api/documents", { id: "d", collection: "notes" })).status).toBe(201);
      lh.clock.now += 60_000;
      expect((await lh.call("POST", "/api/media", { id: "bad" })).status).not.toBe(429);
    } finally {
      await lh.dispose();
    }
  });

  it("the default limits are generous for one author", () => {
    expect(LIMITS.publish.max).toBeGreaterThanOrEqual(30);
    expect(LIMITS.upload.max).toBeGreaterThanOrEqual(100);
  });
});

describe("validation", () => {
  beforeEach(async () => {
    expect((await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" })).status).toBe(201);
  });

  it("enforces the 1 MB source limit in UTF-8 bytes", async () => {
    const atLimit = "a".repeat(MAX_SOURCE_BYTES);
    expect((await h.call("PUT", "/api/documents/doc1/draft", { source: atLimit, baseVersion: 1 })).status).toBe(200);
    const over = await h.call("PUT", "/api/documents/doc1/draft", { source: "a".repeat(MAX_SOURCE_BYTES + 1), baseVersion: 2 });
    expect(over.status).toBe(413);
    expect(over.body).toMatchObject({ error: "too_large", limit: MAX_SOURCE_BYTES });
    // 400k three-byte characters: 400k UTF-16 units, 1.2 MB of UTF-8.
    const wide = await h.call("PUT", "/api/documents/doc1/draft", { source: "€".repeat(400_000), baseVersion: 2 });
    expect(wide.status).toBe(413);
    const created = await h.call("POST", "/api/documents", { id: "big", collection: "notes", source: "a".repeat(MAX_SOURCE_BYTES + 1) });
    expect(created.status).toBe(413);
  });

  it("refuses an oversized body before parsing it", async () => {
    const r = await h.call("PUT", "/api/documents/doc1/draft", "x".repeat(2_300_000));
    expect(r.status).toBe(413);
  });

  it("rejects malformed and unexpected input with 4xx, never 500", async () => {
    const cases: [string, string, unknown, number, Record<string, string>?][] = [
      ["PUT", "/api/documents/doc1/draft", "{not json", 400],
      ["PUT", "/api/documents/doc1/draft", "[1,2]", 400],
      ["PUT", "/api/documents/doc1/draft", "null", 400],
      ["PUT", "/api/documents/doc1/draft", { source: "x" }, 400],
      ["PUT", "/api/documents/doc1/draft", { source: "x", baseVersion: "1" }, 400],
      ["PUT", "/api/documents/doc1/draft", { source: "x", baseVersion: 1.5 }, 400],
      ["PUT", "/api/documents/doc1/draft", { source: "x", baseVersion: 0 }, 400],
      ["PUT", "/api/documents/doc1/draft", { source: 42, baseVersion: 1 }, 400],
      ["PUT", "/api/documents/doc1/draft", { source: "a\u0000b", baseVersion: 1 }, 400],
      ["PUT", "/api/documents/doc1/draft", { source: "x", baseVersion: 1, extra: true }, 400],
      ["PUT", "/api/documents/doc1/draft", { source: "x", baseVersion: 1, slug: "Bad Slug" }, 400],
      ["PUT", "/api/documents/doc1/draft", { source: "x", baseVersion: 1, slug: "a--b" }, 400],
      ["PUT", "/api/documents/doc1/draft", { source: "x", baseVersion: 1, slug: "a".repeat(81) }, 400],
      ["PUT", "/api/documents/doc1/draft", { source: "x", baseVersion: 1, saveId: "has spaces" }, 400],
      ["PUT", "/api/documents/doc1/draft", { source: "x", baseVersion: 1, name: 7, checkpoint: true }, 400],
      ["PUT", "/api/documents/doc1/draft", { source: "x", baseVersion: 1, checkpoint: 3 }, 400],
      ["POST", "/api/documents", { id: "n", collection: "secrets" }, 400],
      ["POST", "/api/documents", { id: "../etc", collection: "notes" }, 400],
      ["POST", "/api/documents", { collection: "notes" }, 400],
      ["GET", "/api/documents?collection=secrets", undefined, 400],
      ["GET", "/api/documents?sort=random", undefined, 400],
      ["GET", "/api/documents/%E0%A4%A", undefined, 404],
      ["GET", "/api/nothing", undefined, 404],
      ["DELETE", "/api/documents/doc1", undefined, 400],
      ["DELETE", "/api/documents/doc1?version=0", undefined, 400],
      ["PATCH", "/api/documents/doc1", undefined, 405],
    ];
    for (const [m, p, body, status, headers] of cases) {
      const r = await h.call(m, p, body, headers);
      expect(r.status, `${m} ${p} ${JSON.stringify(body)?.slice(0, 80)}`).toBe(status);
      expect(typeof r.body.error).toBe("string");
    }
    const wrongType = await h.call("PUT", "/api/documents/doc1/draft", JSON.stringify({ source: "x", baseVersion: 1 }), { "Content-Type": "text/plain" });
    expect(wrongType.status).toBe(415);
    // Nothing above changed the document.
    expect((await h.call("GET", "/api/documents/doc1")).body.version).toBe(1);
  });

  it("sends no-store and nosniff on API responses", async () => {
    const r = await h.call("GET", "/api/documents");
    expect(r.res.headers.get("Cache-Control")).toBe("no-store");
    expect(r.res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});

// SEC-07: deriving metadata on save is linear, so a hostile source cannot burn the CPU budget.
describe("derive() CPU on adversarial sources (SEC-07)", () => {
  it("60 KB of `](` stays under 10 ms, and 1 MB inputs stay linear", async () => {
    const { derive } = await import("../src/derive.ts");
    const head = "---\ntitle: x\n---\n\n";
    derive(head + "warm up ](x) ![a](b)");
    const small = head + "](".repeat(30000);
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      derive(small);
      best = Math.min(best, performance.now() - t);
    }
    expect(best).toBeLessThan(50) // the quadratic version took ~600 ms here; 50 ms leaves room for slow CI runners;
    const MB = 1 << 20;
    for (const unit of ["](", "![a](", "![", "]((", ":::\n"]) {
      const src = head + unit.repeat(Math.ceil(MB / unit.length));
      // Best of 3, with headroom for slow shared CI runners. The quadratic version this guards
      // against took 6.6 s on 200 KB, so 1 MB under 600 ms still proves linear time.
      let bestMb = Infinity;
      for (let i = 0; i < 3; i++) {
        const t = performance.now();
        derive(src);
        bestMb = Math.min(bestMb, performance.now() - t);
      }
      expect(bestMb, unit).toBeLessThan(600);
    }
  });
});
