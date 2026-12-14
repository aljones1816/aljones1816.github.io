/**
 * Library metadata derived from a source at write time (title, description, tags, word count)
 * and the content hash. Cheap by design: frontmatter is a few lines and the word count is one
 * linear pass, so a save stays far inside the Workers Free 10 ms CPU budget. Rendering never
 * happens here; it stays in the browser.
 */
import { parseFrontmatter, splitFrontmatter } from "../../packages/render/src/frontmatter.ts";
import { mediaRefs } from "../../packages/render/src/resolvers.ts";

export interface Derived {
  title: string;
  description: string;
  tags: string[];
  words: number;
  /** Studio media ids the source refers to (`/media/<id>/…`), in order of first use. */
  mediaIds: string[];
}

export function derive(source: string): Derived {
  const { raw, body } = splitFrontmatter(source);
  let data: Record<string, unknown> = {};
  if (raw !== null) {
    try {
      data = parseFrontmatter(raw).data as Record<string, unknown>;
    } catch {
      data = {};
    }
  }
  const str = (v: unknown) => (typeof v === "string" ? v.slice(0, 500) : "");
  return {
    title: str(data.title),
    description: str(data.description),
    tags: Array.isArray(data.tags) ? data.tags.slice(0, 50).map((t) => String(t).slice(0, 80)) : [],
    words: wordCount(body),
    mediaIds: mediaRefs(body).slice(0, 500),
  };
}

/** Above this size the exact (regex) count is replaced by a single-pass estimate, to bound CPU. */
export const EXACT_WORDS_LIMIT = 200_000;

/**
 * Same rule as the studio's word count (studio/app/src/lib/text.ts), on the body. Very large
 * bodies use `fastWordCount` instead: the exact rule costs ~15 ms of CPU on 1 MB in Node, over the
 * Workers Free 10 ms budget, and the number is only shown in the library.
 */
export function wordCount(body: string): number {
  if (body.length > EXACT_WORDS_LIMIT) return fastWordCount(body);
  const text = body
    .replace(/^ {0,3}:{2,}.*$/gm, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\]\([^)]*\)/g, " ")
    .replace(/[#>*_`~|[\]-]+/g, " ");
  let n = 0;
  for (const w of text.split(/\s+/)) if (/[\p{L}\p{N}]/u.test(w)) n++;
  return n;
}

/** Whitespace-separated tokens that contain a letter or digit (non-ASCII counts as a letter). */
export function fastWordCount(text: string): number {
  let n = 0;
  let inTok = false;
  let hasAlnum = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 10 || c === 9 || c === 13) {
      if (inTok && hasAlnum) n++;
      inTok = hasAlnum = false;
    } else {
      inTok = true;
      if (!hasAlnum && ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c > 127)) hasAlnum = true;
    }
  }
  if (inTok && hasAlnum) n++;
  return n;
}

/** SHA-256 of the UTF-8 bytes, lowercase hex. Native in Workers and Node. */
export async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  let s = "";
  for (const b of new Uint8Array(d)) s += b.toString(16).padStart(2, "0");
  return s;
}

/** Random id with a sortable time prefix: `<prefix>_<base36 ms>_<16 hex>`. */
export function newId(prefix: string, now = Date.now()): string {
  const r = new Uint8Array(8);
  crypto.getRandomValues(r);
  let hex = "";
  for (const b of r) hex += b.toString(16).padStart(2, "0");
  return `${prefix}_${now.toString(36)}_${hex}`;
}
