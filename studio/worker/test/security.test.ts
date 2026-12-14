/** Auth fail-closed default, the token-gated local dev bypass, CSRF rules, size limits and bad input. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { harness, TEST_DEV_TOKEN, type Harness } from "./harness.ts";
import { handle } from "../src/index.ts";
import { DEV_TOKEN_HEADER, isDevBypass, type AccessVerifier } from "../src/auth.ts";
import { MAX_SOURCE_BYTES } from "../src/validate.ts";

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
      ["DELETE", "/api/documents/doc1", undefined, 405],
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
