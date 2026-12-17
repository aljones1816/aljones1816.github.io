/**
 * The real thing: `wrangler dev --local` (workerd + local D1) on a temporary state directory,
 * seeded with the site's content by scripts/seed.ts, exercised over HTTP.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONTENT = path.resolve(ROOT, "../../fixtures/content");
const WRANGLER = path.join(ROOT, "../node_modules/wrangler/bin/wrangler.js");
const PORT = 18787 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const ENV = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" };
/** A per-run dev token, as the dev launcher makes one (the Vite proxy would add it for loopback clients). */
const TOKEN = randomBytes(24).toString("hex");
const TOKEN_HEADER = "X-Studio-Dev-Token";

let state: string;
let proc: ChildProcess;
let log = "";

beforeAll(async () => {
  state = fs.mkdtempSync(path.join(os.tmpdir(), "studio-live-"));
  // wrangler.jsonc serves the app build as static assets; wrangler refuses to start if the directory
  // is missing (a fresh clone before `npm run build`). An empty one is enough for the API.
  fs.mkdirSync(path.join(ROOT, "../app/dist"), { recursive: true });
  execFileSync(process.execPath, [path.join(ROOT, "scripts/seed.ts"), "--persist", state], { cwd: ROOT, env: ENV, stdio: "pipe" });
  proc = spawn(process.execPath, [WRANGLER, "dev", "--local", "--ip", "127.0.0.1", "--port", String(PORT), "--persist-to", state, "--var", "STUDIO_DEV_AUTH_BYPASS:1", "--var", `STUDIO_DEV_TOKEN:${TOKEN}`, "--show-interactive-dev-session=false"], { cwd: ROOT, env: ENV, stdio: ["ignore", "pipe", "pipe"], detached: true });
  proc.stdout!.on("data", (d) => (log += d));
  proc.stderr!.on("data", (d) => (log += d));
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`, { headers: { [TOKEN_HEADER]: TOKEN } })).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`wrangler dev did not start:\n${log}`);
}, 90_000);

afterAll(async () => {
  // wrangler runs workerd as children: stop the whole process group.
  if (proc?.pid) {
    const exited = new Promise((r) => (proc.exitCode === null ? proc.once("exit", r) : r(null)));
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
    await exited;
    await new Promise((r) => setTimeout(r, 300));
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  fs.rmSync(state, { recursive: true, force: true });
});

const api = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
  // Writes carry the same-origin Origin a browser sends; the API refuses writes without one.
  const origin = method === "GET" || method === "HEAD" ? {} : { Origin: BASE };
  const res = await fetch(`${BASE}${p}`, { method, headers: { [TOKEN_HEADER]: TOKEN, ...origin, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* binary */
  }
  return { status: res.status, json, res };
};

describe("wrangler dev", () => {
  it("imported every site Markdown file byte for byte as a published document", async () => {
    const exp = await api("GET", "/api/export?revisions=1");
    expect(exp.status).toBe(200);
    let n = 0;
    for (const coll of fs.readdirSync(CONTENT)) {
      for (const file of fs.readdirSync(path.join(CONTENT, coll)).filter((f) => f.endsWith(".md"))) {
        const bytes = fs.readFileSync(path.join(CONTENT, coll, file));
        const doc = exp.json.documents.find((d: any) => d.collection === coll && d.slug === file.slice(0, -3));
        expect(doc, `${coll}/${file}`).toBeTruthy();
        expect(doc.status).toBe("published");
        expect(Buffer.from(doc.source, "utf8").equals(bytes)).toBe(true);
        expect(Buffer.from(doc.publishedSource, "utf8").equals(bytes)).toBe(true);
        const rev = exp.json.revisions.find((r: any) => r.docId === doc.id && r.kind === "import");
        expect(Buffer.from(rev.source, "utf8").equals(bytes)).toBe(true);
        n++;
      }
    }
    expect(n).toBeGreaterThan(5);
  });

  it("saves, refuses a stale write with 409, and replays a retried save", async () => {
    const id = "notes-make-retries-safe";
    const doc = (await api("GET", `/api/documents/${id}`)).json;
    const s = await api("PUT", `/api/documents/${id}/draft`, { source: doc.source + "\nLive edit.\n", baseVersion: doc.version, saveId: "live-1", clientId: "tab-live" });
    expect(s.status).toBe(200);
    expect(s.json.status).toBe("changed");
    const replay = await api("PUT", `/api/documents/${id}/draft`, { source: doc.source + "\nLive edit.\n", baseVersion: doc.version, saveId: "live-1", clientId: "tab-live" });
    expect(replay.json).toMatchObject({ version: s.json.version, replayed: true });
    const stale = await api("PUT", `/api/documents/${id}/draft`, { source: "stale", baseVersion: doc.version, saveId: "live-2" });
    expect(stale.status).toBe(409);
    expect(stale.json.current.source).toBe(doc.source + "\nLive edit.\n");
  });

  it("is fail-closed for any hostname but localhost, even with the dev flag", async () => {
    // fetch() cannot set Host; node:http can.
    const withHost = (host: string, headers: Record<string, string> = { [TOKEN_HEADER]: TOKEN }) =>
      new Promise<number>((resolve, reject) => {
        http.get({ host: "127.0.0.1", port: PORT, path: "/api/documents", headers: { Host: host, ...headers } }, (res) => (res.resume(), resolve(res.statusCode ?? 0))).on("error", reject);
      });
    expect(await withHost(`127.0.0.1:${PORT}`)).toBe(200);
    expect(await withHost("studio.alanjones.dev")).toBe(401);
    expect(await withHost("localhost.example.com")).toBe(401);
    // I8: what a LAN client can forge (wrangler dev trusts a client-sent CF-Connecting-IP) is not enough.
    expect(await withHost("localhost", { "CF-Connecting-IP": "127.0.0.1" })).toBe(401);
    expect(await withHost("localhost", {})).toBe(401);
    expect(await withHost("localhost", { [TOKEN_HEADER]: TOKEN, "X-Forwarded-For": "192.0.2.10" })).toBe(401);
  });

  it("enforces size limits in the real runtime", async () => {
    const r = await api("POST", "/api/documents", { id: "big-live", collection: "notes", source: "x".repeat(1_000_001) });
    expect(r.status).toBe(413);
  });
});
