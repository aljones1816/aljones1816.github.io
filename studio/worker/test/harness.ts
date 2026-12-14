/**
 * Test harness: the Worker's real handler running in Node against a real local D1 (workerd's
 * SQLite, via wrangler's getPlatformProxy), with migrations applied to a fresh in-memory database.
 */
import { getPlatformProxy } from "wrangler";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handle, type Env, type HandleOptions } from "../src/index.ts";
import { DEV_TOKEN_HEADER } from "../src/auth.ts";
import { RateLimiter } from "../src/limits.ts";

/** The dev token the harness configures and sends (what the Vite proxy does for loopback clients). */
export const TEST_DEV_TOKEN = "test-dev-token-0123456789abcdef";

/** The harness's own origin, as a browser on the studio would send it on writes. */
export const ORIGIN = "http://localhost:8787";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function migrations(db: D1Database) {
  const dir = path.join(ROOT, "migrations");
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    const sql = fs.readFileSync(path.join(dir, f), "utf8");
    // Strip comments, split on statement ends (the migrations contain no string literals with ';').
    const stmts = sql.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean);
    await db.batch(stmts.map((s) => db.prepare(s)));
  }
}

export interface Harness {
  db: D1Database;
  env: Env;
  clock: { now: number };
  call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: any; res: Response }>;
  /** Send raw bytes (media uploads). */
  put: (path: string, bytes: Uint8Array, contentType: string, headers?: Record<string, string>) => Promise<{ status: number; body: any; res: Response }>;
  reset: () => Promise<void>;
  dispose: () => Promise<void>;
}

export async function harness(opts: HandleOptions = {}, extraEnv: Partial<Env> = {}): Promise<Harness> {
  // The harness clock stands still, so the per-isolate rate limiter would never refill: tests get an
  // unlimited one unless they pass their own (security.test.ts tests the limits).
  opts = { limiter: new RateLimiter({}), ...opts };
  const proxy = await getPlatformProxy<{ DB: D1Database; MEDIA: R2Bucket }>({ configPath: path.join(ROOT, "wrangler.jsonc"), persist: false });
  const db = proxy.env.DB;
  // GitHub publishing is off unless a test configures it (GITHUB_TOKEN etc. in extraEnv).
  const env: Env = { DB: db, MEDIA: proxy.env.MEDIA, STUDIO_DEV_AUTH_BYPASS: "1", STUDIO_DEV_TOKEN: TEST_DEV_TOKEN, ...extraEnv };
  const clock = { now: Date.parse("2026-12-14T12:00:00.000Z") };
  const reset = async () => {
    const { results } = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>();
    for (const r of results) await db.prepare(`DROP TABLE IF EXISTS "${r.name}"`).run();
    await migrations(db);
  };
  await reset();
  const call: Harness["call"] = async (method, p, body, headers = {}) => {
    // Writes carry the Origin a browser would send (same-origin): the API refuses writes without one.
    const origin = method === "GET" || method === "HEAD" ? {} : { Origin: ORIGIN };
    const init: RequestInit = { method, headers: { [DEV_TOKEN_HEADER]: TEST_DEV_TOKEN, ...origin, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers } };
    if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
    const res = await handle(new Request(`http://localhost:8787${p}`, init), env, { now: () => clock.now, ...opts });
    const text = await res.clone().text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, body: parsed, res };
  };
  const put: Harness["put"] = async (p, bytes, contentType, headers = {}) => {
    const res = await handle(new Request(`http://localhost:8787${p}`, { method: "PUT", headers: { [DEV_TOKEN_HEADER]: TEST_DEV_TOKEN, Origin: ORIGIN, "Content-Type": contentType, "Content-Length": String(bytes.byteLength), ...headers }, body: bytes }), env, { now: () => clock.now, ...opts });
    const text = await res.clone().text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, body: parsed, res };
  };
  return { db, env, clock, call, put, reset, dispose: () => proxy.dispose() };
}
