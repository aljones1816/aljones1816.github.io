/**
 * A cheap per-isolate rate limiter for the expensive routes (publishing talks to GitHub with the
 * repository token; uploads write to R2). It is not a global limit: Cloudflare may run several
 * isolates, and each starts empty. Its job is to cap the damage a runaway client or a hijacked tab
 * can do in one isolate, at no cost and with no extra binding. Limits are generous for one author:
 * a normal publish is a handful of requests and an image upload is one register plus a few files.
 * (Global limits would need Cloudflare's rate-limiting rules or the Workers rate-limit binding; see
 * studio/docs/DEPLOY.md, "Rate limiting".)
 */

export interface Limit {
  /** Requests allowed per window. */
  max: number;
  windowMs: number;
}

export const LIMITS = {
  publish: { max: 60, windowMs: 60_000 },
  upload: { max: 240, windowMs: 60_000 },
} as const satisfies Record<string, Limit>;

export type Bucket = keyof typeof LIMITS;

/** Fixed-window counters. `take` returns 0 when allowed, else the seconds to wait. */
export class RateLimiter {
  private windows = new Map<string, { start: number; count: number }>();
  constructor(private limits: Record<string, Limit> = LIMITS) {}

  take(bucket: string, now: number): number {
    const l = this.limits[bucket];
    if (!l) return 0;
    let w = this.windows.get(bucket);
    if (!w || now - w.start >= l.windowMs) {
      w = { start: now, count: 0 };
      this.windows.set(bucket, w);
    }
    if (w.count >= l.max) return Math.max(1, Math.ceil((w.start + l.windowMs - now) / 1000));
    w.count++;
    return 0;
  }

  reset() {
    this.windows.clear();
  }
}

/** Which bucket a request falls in, if any. */
export function bucketFor(method: string, path: string): Bucket | null {
  if (method === "POST" && (/^\/api\/documents\/[^/]+\/publish(\/prepare)?$/.test(path) || /^\/api\/publish\/[^/]+\/(blobs|commit)$/.test(path))) return "publish";
  if ((method === "POST" && path === "/api/media") || (method === "PUT" && /^\/api\/media\/[^/]+\/files\/[^/]+$/.test(path))) return "upload";
  return null;
}
