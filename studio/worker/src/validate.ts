/** Input validation. Every field a client sends is checked here before it reaches SQL. */
import { HttpError } from "./http.ts";

export const COLLECTIONS = ["notes", "projects", "workbench", "pages"] as const;
export type Collection = (typeof COLLECTIONS)[number];

/** Same rule as the studio's slug field (studio/app/src/lib/collections.ts). */
export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_SLUG = 80;
/** Largest document source, in UTF-8 bytes. */
export const MAX_SOURCE_BYTES = 1_000_000;
export const MAX_LABEL = 120;
/** In a `u` regex a surrogate pair is one code point, so this matches only unpaired halves. */
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

const bad = (field: string, message: string) => new HttpError(400, "invalid", message, { field });

export function collection(v: unknown, field = "collection"): Collection {
  if (typeof v !== "string" || !(COLLECTIONS as readonly string[]).includes(v)) throw bad(field, `"${field}" must be one of ${COLLECTIONS.join(", ")}.`);
  return v as Collection;
}

export function slug(v: unknown, field = "slug"): string {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_SLUG || !SLUG_RE.test(v)) throw bad(field, `"${field}" must be 1–${MAX_SLUG} lowercase letters, numbers and single hyphens.`);
  return v;
}

export function source(v: unknown, field = "source"): string {
  if (typeof v !== "string") throw bad(field, `"${field}" must be a string.`);
  // Cheap upper bound first (UTF-16 length ≤ UTF-8 bytes × 1), exact count only when near the limit.
  if (v.length > MAX_SOURCE_BYTES || (v.length > MAX_SOURCE_BYTES / 3 && new TextEncoder().encode(v).byteLength > MAX_SOURCE_BYTES)) {
    throw new HttpError(413, "too_large", `A document can be at most ${MAX_SOURCE_BYTES / 1_000_000} MB.`, { field, limit: MAX_SOURCE_BYTES });
  }
  if (v.includes("\u0000")) throw bad(field, `"${field}" must not contain NUL characters.`);
  // An unpaired UTF-16 surrogate cannot be stored as UTF-8: D1 would silently turn it into U+FFFD
  // and the client would show "Saved" for text the server does not hold. Refuse it instead.
  if (LONE_SURROGATE.test(v)) throw bad(field, `"${field}" contains a broken character (half of an emoji or symbol). Delete it and type it again.`);
  return v;
}

export function version(v: unknown, field = "baseVersion"): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) throw bad(field, `"${field}" must be a positive integer.`);
  return v;
}

export function id(v: unknown, field: string): string {
  if (typeof v !== "string" || !ID_RE.test(v)) throw bad(field, `"${field}" must be 1–100 letters, digits, "-" or "_".`);
  return v;
}

export function optionalId(v: unknown, field: string): string | null {
  return v === undefined || v === null ? null : id(v, field);
}

export function label(v: unknown, field = "name"): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw bad(field, `"${field}" must be a string.`);
  const t = v.replace(/\s+/g, " ").trim();
  if (t.length > MAX_LABEL) throw bad(field, `"${field}" can be at most ${MAX_LABEL} characters.`);
  return t || null;
}

/** Reject unknown keys so typos in a client are loud rather than silently ignored. */
export function only(body: Record<string, unknown>, keys: string[]) {
  for (const k of Object.keys(body)) if (!keys.includes(k)) throw bad(k, `Unknown field "${k}".`);
}
