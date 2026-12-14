#!/usr/bin/env node
/**
 * Local studio on the real API: `npm run dev` (from studio/).
 *
 * Starts `wrangler dev` (Worker + local D1, bound to 127.0.0.1:8787) and the Vite dev server
 * (127.0.0.1:4175) with a fresh random dev token for this run. The Worker's dev auth bypass needs
 * that token (studio/worker/src/auth.ts); only the Vite proxy knows it, and it adds it only for
 * clients on this computer, so nothing on the LAN can use the bypass. Ctrl+C stops both.
 *
 * Seed the local database once first: `npm run migrate -w @survey-studio/worker && npm run seed -w @survey-studio/worker`.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STUDIO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NM = path.join(STUDIO, "node_modules");
const token = randomBytes(24).toString("hex");
const env = { ...process.env, WRANGLER_SEND_METRICS: "false" };

// wrangler.jsonc serves the app build as static assets and refuses to start without the directory
// (a fresh clone before `npm run build`). Vite serves the app in dev; wrangler only needs it to exist.
mkdirSync(path.join(STUDIO, "app/dist"), { recursive: true });

const procs = [
  spawn(process.execPath, [path.join(NM, "wrangler/bin/wrangler.js"), "dev", "--local", "--ip", "127.0.0.1", "--port", "8787", "--var", "STUDIO_DEV_AUTH_BYPASS:1", "--var", `STUDIO_DEV_TOKEN:${token}`], { cwd: path.join(STUDIO, "worker"), env, stdio: "inherit", detached: true }),
  spawn(process.execPath, [path.join(NM, "vite/bin/vite.js"), "--host", "127.0.0.1"], { cwd: path.join(STUDIO, "app"), env: { ...env, VITE_STUDIO_API: "http", STUDIO_DEV_TOKEN: token }, stdio: "inherit", detached: true }),
];

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const p of procs) {
    try {
      process.kill(-p.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  setTimeout(() => {
    for (const p of procs) {
      try {
        process.kill(-p.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    process.exit(code);
  }, 1500);
}
for (const p of procs) p.on("exit", (c) => stop(c ?? 1));
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
