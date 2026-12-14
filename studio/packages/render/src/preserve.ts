/**
 * Block-level source preservation.
 *
 * When a document is loaded, every top-level block remembers the exact source text it came from
 * (and the whitespace that followed it). When the document is serialized again, a block whose
 * content is unchanged is emitted from that remembered source, byte for byte; only blocks the
 * author actually edited are re-serialized in canonical form. "Unchanged" means: re-parsing the
 * remembered source (with the document's link definitions and footnotes in scope) yields the
 * same node, ignoring positions and source-style hints.
 */
import type { MdNode } from "./ast.ts";
import { parseBlocks } from "./block.ts";
import { textHash } from "./util.ts";
import type { RefDef } from "./inline.ts";

export interface BlockSource {
  text: string;
  /** Whitespace that followed the block in the original (only reused before its original successor). */
  sep: string;
  /**
   * Hash of the source text of the block that originally followed (the separator is reused only
   * while that same block still follows), and whether the block was the last one. Content-based,
   * so a block's remembered source is unaffected by edits elsewhere in the document.
   */
  next?: string;
  last?: boolean;
}

/** Source text and following separator for each top-level child of `tree` (parsed from `body`). */
export function blockSources(body: string, tree: MdNode): Array<BlockSource | undefined> {
  const src = body.replace(/\r\n?/g, "\n");
  const lines = src.split("\n");
  const kids = tree.children ?? [];
  const starts = kids.map((k) => k.pos?.[0]);
  const out = kids.map((k, i) => {
    const start = starts[i];
    if (start === undefined) return undefined;
    // the next block that has a position and starts later
    let end = lines.length;
    for (let j = i + 1; j < kids.length; j++) {
      const s = starts[j];
      if (s !== undefined) {
        if (s <= start) return undefined; // two blocks share a line: not separable
        end = s;
        break;
      }
    }
    const chunk = lines.slice(start, end);
    let blank = 0;
    while (chunk.length > 1 && chunk[chunk.length - 1].trim() === "") {
      chunk.pop();
      blank++;
    }
    const isLast = end === lines.length;
    // Lines were split on "\n": the last element is "" when the source ends with a newline.
    const sep = isLast ? "\n".repeat(Math.max(0, blank)) : "\n".repeat(blank + 1);
    return { text: chunk.join("\n"), sep, last: isLast } as BlockSource;
  });
  out.forEach((b, i) => {
    const n = out[i + 1];
    if (b && n) b.next = textHash(n.text);
  });
  return out;
}

const IGNORED = new Set(["pos", "style", "altChildren", "rawLabel"]);

/**
 * Canonical comparison key for a node: positions and source-style hints are ignored, keys are
 * sorted, null/undefined are equivalent, and adjacent text nodes are merged (an entity such as
 * `&copy;` parses to its own text node; an editor stores plain text). Editors therefore do not
 * have to reproduce the parser's exact object shape for a block to count as unchanged.
 */
export function canonicalKey(n: MdNode): string {
  return JSON.stringify(canon(n));
}
function canon(v: unknown): unknown {
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    for (const x of v) {
      const c = canon(x) as Record<string, unknown>;
      const prev = out[out.length - 1] as Record<string, unknown> | undefined;
      if (c && prev && c.type === "text" && prev.type === "text" && Object.keys(c).length === 2 && Object.keys(prev).length === 2) {
        prev.value = String(prev.value) + String(c.value);
        continue;
      }
      out.push(c);
    }
    return out;
  }
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (IGNORED.has(k) || x === undefined || x === null) continue;
      o[k] = canon(x);
    }
    return o;
  }
  return v;
}
const strip = canonicalKey;

export interface PreserveContext {
  refs: Map<string, RefDef>;
  footnotes: Set<string>;
}

/**
 * Returns a `preserve` callback for `serialize`. `sourceOf(node, i)` supplies the remembered
 * source for the block now at index i (editors store it on the block node).
 */
export function createPreserver(ctx: PreserveContext, sourceOf: (node: MdNode, index: number) => BlockSource | undefined) {
  const cache = new Map<string, string | null>();
  return (node: MdNode, index: number): BlockSource | undefined => {
    const src = sourceOf(node, index);
    if (!src) return undefined;
    let parsed = cache.get(src.text);
    if (parsed === undefined) {
      const kids = parseBlocks(src.text, { context: ctx }).tree.children ?? [];
      parsed = kids.length === 1 ? strip(kids[0]) : null;
      cache.set(src.text, parsed);
    }
    return parsed !== null && parsed === strip(node) ? src : undefined;
  };
}
