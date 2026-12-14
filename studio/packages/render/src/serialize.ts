/**
 * Canonical Markdown serializer for the Survey Studio AST.
 *
 * Guarantees (tested):
 *  1. Round-trip safety: parse(serialize(ast)) is structurally equal to ast.
 *  2. Determinism and idempotence: serialize(parse(serialize(parse(x)))) === serialize(parse(x)).
 *  3. Style preservation: source-style hints recorded by the parser (`node.style`) are honoured,
 *     so unchanged constructs keep their spelling (bullet char, fence, setext, hard-break style,
 *     table delimiter row, thematic-break spelling, link title quotes, entity spelling).
 *
 * Minimal escaping: characters are escaped only where they could otherwise start Markdown syntax.
 */
import type { Attr, MdNode } from "./ast.ts";
import { parseInlines, matchAutolinkLiteral } from "./inline.ts";
import { parseBlocks } from "./block.ts";
import { textHash } from "./util.ts";

function matchEmailLiteral(s: string): { text: string } | null {
  const m = /^[a-zA-Z0-9.+_-]+@[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+/.exec(s);
  if (!m) return null;
  let text = m[0];
  while (text.endsWith(".")) text = text.slice(0, -1);
  return { text };
}

function strip(nodes: MdNode[]): unknown {
  return JSON.stringify(nodes, (k, v) => (k === "style" || k === "pos" || k === "altChildren" ? undefined : v));
}
function sameInlines(source: string, nodes: MdNode[]): boolean {
  const parsed = parseInlines(source.trim(), { refs: currentRefs, footnotes: currentFootnotes, smart: false });
  return strip(parsed) === strip(nodes);
}
let currentRefs = new Map<string, { url: string; title: string | null; label: string }>();
let currentFootnotes = new Set<string>();

export interface SerializeOptions {
  /**
   * Called for each top-level block. Return the block's original source (and the separator
   * that followed it) to emit it verbatim; see preserve.ts.
   */
  preserve?: (node: MdNode, index: number) => { text: string; sep: string; next?: string; last?: boolean } | undefined;
}

export function serialize(root: MdNode, opts: SerializeOptions = {}): string {
  const children = root.children ?? [];
  currentRefLabels = new Set();
  currentRefs = new Map();
  currentFootnotes = new Set();
  const collect = (n: MdNode) => {
    if (n.type === "definition") {
      currentRefLabels.add((n.identifier ?? "").toUpperCase());
      if (!currentRefs.has(n.identifier ?? "")) currentRefs.set(n.identifier ?? "", { url: n.url ?? "", title: n.title ?? null, label: n.label ?? "" });
    }
    if (n.type === "footnoteDefinition") currentFootnotes.add(n.identifier ?? "");
    for (const c of n.children ?? []) collect(c);
  };
  collect(root);
  type Kept = { sep: string; next?: string; last?: boolean; text: string };
  const parts: Array<{ text: string; node: MdNode; i: number; kept?: Kept }> = [];
  children.forEach((child, i) => {
    const kept = opts.preserve?.(child, i);
    const text = kept ? kept.text : block(child, { prev: children[i - 1], next: children[i + 1] });
    if (text !== "") parts.push({ text, node: child, i, kept });
  });
  if (!parts.length) return "";
  // Where a remembered block now meets a block it did not originally neighbour, make sure the
  // two still parse as two blocks (e.g. two adjacent lists with the same bullet would merge);
  // if not, fall back to canonical text, which alternates markers / fences code.
  const canonical = (p: (typeof parts)[number]) => {
    p.text = block(p.node, { prev: children[p.i - 1], next: children[p.i + 1] });
    p.kept = undefined;
  };
  const adjacent = (a: (typeof parts)[number], b: (typeof parts)[number]) => !!(a.kept && b.kept && a.kept.next !== undefined && a.kept.next === textHash(b.kept.text));
  for (let i = 0; i + 1 < parts.length; i++) {
    const a = parts[i], b = parts[i + 1];
    if (adjacent(a, b) || !(a.kept || b.kept)) continue;
    if (!/^(list|code|html|footnoteDefinition)$/.test(a.node.type)) continue;
    if ((parseBlocks(a.text + "\n\n" + b.text).tree.children ?? []).length !== 2) {
      if (a.kept) canonical(a);
      if (b.kept) canonical(b);
    }
  }
  let out = "";
  parts.forEach((p, i) => {
    out += p.text;
    const next = parts[i + 1];
    if (next) out += adjacent(p, next) ? p.kept!.sep : "\n\n";
    else out += p.kept?.last ? p.kept.sep : "\n";
  });
  return out;
}

interface Ctx {
  prev?: MdNode;
  next?: MdNode;
  bulletOverride?: string;
}

export function serializeBlock(node: MdNode): string {
  return block(node, {});
}

function blocks(nodes: MdNode[], sep: string): string {
  return nodes.map((n, i) => block(n, { prev: nodes[i - 1], next: nodes[i + 1] })).join(sep);
}

function indentLines(s: string, first: string, rest: string): string {
  return s
    .split("\n")
    .map((line, i) => (line === "" ? (i === 0 ? first.trimEnd() : "") : (i === 0 ? first : rest) + line))
    .join("\n");
}

function block(node: MdNode, ctx: Ctx): string {
  switch (node.type) {
    case "paragraph": {
      // Optimistic minimal escaping, verified by re-parsing; conservative escaping otherwise.
      const optimistic = inlines(node.children ?? [], { lineStart: true, optimistic: true });
      let s = sameInlines(optimistic, node.children ?? []) ? optimistic : inlines(node.children ?? [], { lineStart: true });
      // A paragraph followed by a list could swallow it as a lazy line; a paragraph that looks
      // like a table delimiter row or setext underline is escaped by `inlines`.
      if (s === "") s = "&#x20;";
      return s;
    }
    case "heading": {
      const setext = node.style?.setext as string | undefined;
      const content = inlines(node.children ?? [], { lineStart: true, heading: true });
      if (setext && (node.depth === 1 || node.depth === 2) && content) {
        const ch = node.depth === 1 ? "=" : "-";
        const u = setext[0] === ch ? setext : ch.repeat(3);
        return content + "\n" + u;
      }
      const one = content.replace(/\n/g, " ");
      const safe = /(?:^|[ \t])#+[ \t]*$/.test(one) ? one.replace(/#([ \t]*)$/, "\\#$1") : one;
      return "#".repeat(node.depth ?? 1) + (safe ? " " + safe : "");
    }
    case "thematicBreak": {
      const raw = node.style?.raw as string | undefined;
      return raw && /^(?:[-*_][ \t]*){3,}$/.test(raw) ? raw : "---";
    }
    case "blockquote": {
      const inner = blocks(node.children ?? [], "\n\n");
      return inner === "" ? ">" : inner.split("\n").map((l) => (l ? "> " + l : ">")).join("\n");
    }
    case "list":
      return list(node, ctx);
    case "code":
      return code(node, ctx);
    case "math": {
      const value = node.value ?? "";
      let fence = (node.style?.fence as string) || "$$";
      const longest = Math.max(0, ...(value.match(/^\s*\$+/gm) ?? []).map((m) => m.trim().length));
      if (longest >= fence.length) fence = "$".repeat(longest + 1);
      return fence + (node.meta ? node.meta : "") + "\n" + (value ? value + "\n" : "") + fence;
    }
    case "html":
      return node.value ?? "";
    case "table":
      return table(node);
    case "definition":
      return "[" + escapeLabel(node.label ?? node.identifier ?? "") + "]: " + destination(node.url ?? "") + title(node.title, '"');
    case "footnoteDefinition": {
      const inner = blocks(node.children ?? [], "\n\n");
      const head = "[^" + (node.label ?? node.identifier) + "]:";
      if (!inner) return head;
      return indentLines(inner, head + " ", "    ");
    }
    case "containerDirective":
    case "leafDirective":
      return directive(node);
    default:
      // Unknown node types should never reach here; keep them visible rather than dropping.
      return node.value ?? "";
  }
}

function list(node: MdNode, ctx: Ctx): string {
  const ordered = !!node.ordered;
  let bullet = (node.style?.bullet as string) || "-";
  let delim = (node.style?.delimiter as string) || ".";
  // Two adjacent lists of the same kind would merge on re-parse: alternate the marker.
  const prev = ctx.prev;
  if (prev && prev.type === "list" && !!prev.ordered === ordered) {
    if (ordered) delim = ((prev.style?.delimiter as string) || ".") === "." ? ")" : ".";
    else bullet = ((prev.style?.bullet as string) || "-") === "-" ? "*" : "-";
  }
  const start = node.start ?? 1;
  const spread = !!node.spread || (node.children ?? []).some((c) => c.spread);
  const items = (node.children ?? []).map((item, i) => {
    let marker = ordered ? `${start + i}${delim}` : bullet;
    const kids = item.children ?? [];
    let inner = blocks(kids, spread ? "\n\n" : "\n");
    if (item.checked === true || item.checked === false) inner = (item.checked ? "[x]" : "[ ]") + (inner ? " " + inner : "");
    // An item whose first line would read as a thematic break must not use the same char.
    if (!ordered && /^(?:[-*_][ \t]*){2,}$/.test(inner.split("\n")[0]) && inner.split("\n")[0].includes(marker)) {
      marker = marker === "-" ? "*" : "-";
    }
    const pad = " ".repeat(marker.length + 1);
    if (inner === "") return marker;
    // Indented code as first block needs the marker followed by exactly one space.
    return indentLines(inner, marker + " ", pad);
  });
  return items.join(spread ? "\n\n" : "\n");
}

function code(node: MdNode, ctx: Ctx = {}): string {
  const value = node.value ?? "";
  // Indented code directly after a list would be absorbed by the list item: use a fence.
  if (node.style?.indented && ctx.prev?.type !== "list" && !node.lang && !node.meta && value.trim() !== "" && !/^\n|\n$/.test(value)) {
    return value
      .split("\n")
      .map((l) => (l ? "    " + l : ""))
      .join("\n");
  }
  let fence = (node.style?.fence as string) || "```";
  const info = (node.lang ?? "") + (node.meta ? " " + node.meta : "");
  if (fence[0] === "`" && info.includes("`")) fence = "~~~";
  const ch = fence[0];
  const runs = value.match(new RegExp("^[ \\t]*\\" + ch + "{3,}", "gm")) ?? [];
  const longest = Math.max(0, ...runs.map((r) => r.trim().length));
  if (longest >= fence.length) fence = ch.repeat(longest + 1);
  return fence + info + "\n" + (value === "" ? "" : value + "\n") + fence;
}

function table(node: MdNode): string {
  const rows = node.children ?? [];
  const align = node.align ?? [];
  const cell = (c: MdNode) => inlines(c.children ?? [], { table: true }).replace(/\n/g, " ");
  const line = (r: MdNode) => "| " + (r.children ?? []).map(cell).join(" | ") + " |";
  const header = rows[0] ? line(rows[0]) : "|  |";
  const raw = node.style?.delimiter as string | undefined;
  const computed = "|" + align.map((a) => " " + (a === "center" ? ":-:" : a === "left" ? ":--" : a === "right" ? "--:" : "---") + " |").join("");
  let delimiter = computed;
  if (raw) {
    const cols = raw.trim().replace(/^\|/, "").replace(/\|$/, "").split("|");
    const rawAlign = cols.map((c) => {
      const t = c.trim();
      return t.startsWith(":") && t.endsWith(":") ? "center" : t.startsWith(":") ? "left" : t.endsWith(":") ? "right" : null;
    });
    if (cols.length === align.length && rawAlign.every((a, i) => a === align[i])) delimiter = raw;
  }
  return [header, delimiter, ...rows.slice(1).map(line)].join("\n");
}

const BARE_VALUE = /^[A-Za-z0-9_.:/+-]+$/;
export function serializeAttributes(attrs: Attr[]): string {
  if (!attrs.length) return "";
  const parts = attrs.map(([k, v]) => {
    if (k === "class" && v && /^[^\s"'<=>`}.#]+$/.test(v)) return "." + v;
    if (v === null) return k;
    if (BARE_VALUE.test(v)) return k + "=" + v;
    return k + '="' + v.replace(/&/g, "&amp;").replace(/"/g, "&quot;") + '"';
  });
  return "{" + parts.join(" ") + "}";
}

function directive(node: MdNode): string {
  const label = node.rawLabel !== null && node.rawLabel !== undefined ? "[" + directiveLabel(node) + "]" : "";
  const head = node.name + label + serializeAttributes(node.attributes ?? []);
  if (node.type === "leafDirective") return "::" + head;
  const inner = blocks(node.children ?? [], "\n\n");
  let fence = (node.style?.fence as string) || ":::";
  const longest = Math.max(0, ...(inner.match(/^[ \t]*:{3,}/gm) ?? []).map((m) => m.trim().length));
  if (longest >= fence.length) fence = ":".repeat(longest + 1);
  return fence + head + "\n" + (inner ? inner + "\n" : "") + fence;
}

function directiveLabel(node: MdNode): string {
  if (node.labelChildren) return inlines(node.labelChildren, { label: true }).replace(/\n/g, " ");
  return node.rawLabel ?? "";
}

// ---------------- inlines ----------------

interface ICtx {
  optimistic?: boolean;
  lineStart?: boolean;
  heading?: boolean;
  table?: boolean;
  label?: boolean;
  inLink?: boolean;
}

export function serializeInlines(nodes: MdNode[]): string {
  return inlines(nodes, { lineStart: true });
}

function inlines(nodes: MdNode[], ctx: ICtx): string {
  let out = "";
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const before = out;
    const nextNode = nodes[i + 1];
    out += inline(n, ctx, before, nextNode);
  }
  return fixLineStarts(out, ctx);
}

/** Escape constructs that only matter at the start of a line (after a soft break or at the start). */
function fixLineStarts(s: string, ctx: ICtx): string {
  if (ctx.table || ctx.label) return s.replace(/\u0000/g, "");
  return s
    .split("\n")
    .map((line, i) => {
      if (i === 0 && !ctx.lineStart) return line;
      return escapeLineStart(line, ctx);
    })
    .join("\n")
    .replace(/\u0000/g, "");
}

const LS_MARK = "\u0000"; // marker for text-origin line starts (see text())

function escapeLineStart(line: string, ctx: ICtx): string {
  if (!line.startsWith(LS_MARK)) return line;
  let l = line.slice(1);
  if (/^#{1,6}(?:[ \t]|$)/.test(l)) l = "\\" + l;
  else if (/^>/.test(l)) l = "\\" + l;
  else if (/^[-+*](?:[ \t]|$)/.test(l)) l = "\\" + l;
  else if (/^(\d{1,9})([.)])(?:[ \t]|$)/.test(l)) l = l.replace(/^(\d{1,9})([.)])/, "$1\\$2");
  else if (/^(?:=+|-+)[ \t]*$/.test(l)) l = "\\" + l;
  else if (/^(?:[-*_][ \t]*){3,}$/.test(l)) l = "\\" + l;
  else if (/^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/.test(l) && l.includes("|")) l = "\\" + l;
  else if (/^:{2,}/.test(l)) l = "\\" + l;
  else if (/^[ \t]/.test(l)) l = l.replace(/^[ \t]+/, (m) => m.replace(/ /g, "&#x20;").replace(/\t/g, "&#x9;"));
  void ctx;
  return l;
}

function inline(n: MdNode, ctx: ICtx, before: string, next?: MdNode): string {
  switch (n.type) {
    case "text":
      return text(n, ctx, before, next);
    case "emphasis":
    case "strong": {
      const inner = inlines(n.children ?? [], { ...ctx, lineStart: false });
      let marker = (n.style?.marker as string) || "*";
      const prevCh = before.slice(-1);
      const nextCh = next ? firstChar(next) : "";
      if (marker === "_" && (/[\p{L}\p{N}]/u.test(prevCh) || /[\p{L}\p{N}]/u.test(nextCh))) marker = "*";
      const m = n.type === "strong" ? marker + marker : marker;
      if (inner === "") return "";
      return m + inner + m;
    }
    case "delete": {
      const inner = inlines(n.children ?? [], { ...ctx, lineStart: false });
      return inner ? "~~" + inner + "~~" : "";
    }
    case "inlineCode": {
      const v = n.value ?? "";
      const runs = v.match(/`+/g) ?? [];
      let len = (n.style?.ticks as number) || 1;
      while (runs.some((r) => r.length === len)) len++;
      const fence = "`".repeat(len);
      const pad = v.startsWith("`") || v.endsWith("`") || (v.startsWith(" ") && v.endsWith(" ") && /[^ ]/.test(v)) || v === "" ? " " : "";
      const value = ctx.table ? v.replace(/\|/g, "\\|") : v;
      return fence + pad + value + pad + fence;
    }
    case "inlineMath":
      return "$$" + (n.value ?? "") + "$$";
    case "break":
      if (ctx.table || ctx.label || ctx.heading) return " ";
      return (n.style?.break === "spaces" ? "  " : "\\") + "\n";
    case "html":
      return n.value ?? "";
    case "footnoteReference":
      return "[^" + (n.label ?? n.identifier) + "]";
    case "link": {
      const inner = inlines(n.children ?? [], { ...ctx, lineStart: false, inLink: true });
      const url = n.url ?? "";
      const auto = n.style?.autolink;
      const plain = (n.children ?? []).length === 1 && n.children![0].type === "text" ? n.children![0].value : undefined;
      if (auto === "angle" && !n.title && plain !== undefined && (plain === url || "mailto:" + plain === url) && /^[A-Za-z][A-Za-z0-9.+-]{1,31}:[^<>\x00-\x20]*$/.test(url)) {
        return "<" + plain + ">";
      }
      if (auto === "literal" && !n.title && plain !== undefined && (plain === url || "http://" + plain === url || "mailto:" + plain === url) && !/[*_~[\]\\`<&]/.test(plain)) {
        const prevCh = before.slice(-1);
        const following = next ? (next.type === "text" ? next.value ?? "" : firstChar(next)) : "";
        const re = matchAutolinkLiteral(plain + following, 0) ?? matchEmailLiteral(plain + following);
        if ((!prevCh || /[\s*_~(]/.test(prevCh)) && re && re.text === plain) return plain;
      }
      return "[" + inner + "](" + destination(url, n.style?.angle as boolean) + title(n.title, n.style?.titleQuote as string) + ")";
    }
    case "linkReference": {
      const inner = inlines(n.children ?? [], { ...ctx, lineStart: false, inLink: true });
      if (n.referenceType === "full") return "[" + inner + "][" + escapeLabel(n.label ?? "") + "]";
      // Shortcut/collapsed references match on the *source* of the link text, so emit the
      // original label if it still spells the same content; otherwise fall back to a full reference.
      const label = n.label ?? "";
      if (sameInlines(label, n.children ?? [])) return "[" + label + "]" + (n.referenceType === "collapsed" ? "[]" : "");
      return "[" + inner + "][" + label + "]";
    }
    case "image": {
      const alt = n.altChildren ? inlines(n.altChildren, { ...ctx, lineStart: false, inLink: true }) : escapeText(n.alt ?? "", {});
      return "![" + alt + "](" + destination(n.url ?? "", n.style?.angle as boolean) + title(n.title, n.style?.titleQuote as string) + ")";
    }
    case "imageReference": {
      const alt = n.altChildren ? inlines(n.altChildren, { ...ctx, lineStart: false, inLink: true }) : escapeText(n.alt ?? "", {});
      if (n.referenceType === "full") return "![" + alt + "][" + escapeLabel(n.label ?? "") + "]";
      if (n.referenceType === "collapsed") return "![" + alt + "][]";
      return "![" + alt + "]";
    }
    default:
      return n.value ?? "";
  }
}

function firstChar(n: MdNode): string {
  if (n.type === "text") return (n.value ?? "")[0] ?? "";
  if (n.type === "emphasis" || n.type === "strong") return (n.style?.marker as string) || "*";
  if (n.type === "delete") return "~";
  if (n.type === "inlineCode") return "`";
  if (n.type === "link" || n.type === "linkReference") return "[";
  if (n.type === "image" || n.type === "imageReference") return "!";
  if (n.type === "html") return "<";
  if (n.type === "break") return "\n";
  return "x";
}

function text(n: MdNode, ctx: ICtx, before: string, next?: MdNode): string {
  const v = n.value ?? "";
  const ent = n.style?.entity as string | undefined;
  if (ent) return ent;
  // Mark line starts that come from text so fixLineStarts only escapes text, not syntax.
  const atStart = before === "" || before.endsWith("\n");
  let s = escapeText(v, ctx, before.slice(-1), next ? firstChar(next) : "");
  // strip spaces before soft breaks (they would become hard breaks)
  s = s.replace(/[ \t]+\n/g, "\n");
  if (ctx.table) s = s.replace(/\|/g, "\\|");
  if (atStart) s = LS_MARK + s;
  s = s.replace(/\n/g, "\n" + LS_MARK);
  // Trailing spaces at the very end of a paragraph are trimmed by the parser; encode them.
  return s;
}

function escapeText(v: string, ctx: ICtx, prevCh = "", nextCh = ""): string {
  let out = "";
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    const p = i === 0 ? prevCh : v[i - 1];
    const nx = i + 1 < v.length ? v[i + 1] : nextCh;
    switch (c) {
      case "\\":
        out += /[!-/:-@[-`{-~]/.test(nx) || nx === "" || nx === "\n" ? "\\\\" : "\\";
        break;
      case "*":
        out += /\s/.test(p || " ") && /\s/.test(nx || " ") && p !== "" && nx !== "" ? "*" : "\\*";
        break;
      case "[":
        out += bracketNeedsEscape(v, i, ctx, nextCh) ? "\\[" : "[";
        break;
      case "]":
        out += nx === "(" || nx === "[" || nx === ":" || ctx.inLink || ctx.label ? "\\]" : "]";
        break;
      case "`":
      case "~":
        out += "\\" + c;
        break;
      case "_":
        out += /[\p{L}\p{N}]/u.test(p) && /[\p{L}\p{N}]/u.test(nx) ? "_" : "\\_";
        break;
      case "<":
        out += /[A-Za-z/!?]/.test(nx) ? "\\<" : "<";
        break;
      case "&":
        out += /^&(?:#x[a-f0-9]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31});/i.test(v.slice(i) + (i + 1 >= v.length ? nextCh : "")) ? "\\&" : "&";
        break;
      case "$":
        out += p === "$" || nx === "$" ? "\\$" : "$";
        break;
      case "!":
        out += nx === "[" ? "\\!" : "!";
        break;
      case "h":
      case "H":
      case "w":
      case "W":
        // Prevent GFM autolink literals from forming out of plain text (`www.x.com`, `http://`).
        if ((ctx as ICtx).inLink === undefined && /^(?:https?:\/\/|www\.)/i.test(v.slice(i)) && (!p || /[\s*_~(]/.test(p))) {
          const m = /^(?:https?:|www)/i.exec(v.slice(i))![0];
          out += m + "\\";
          i += m.length - 1;
        } else out += c;
        break;
      case "@":
        // Prevent a GFM email literal from forming out of text that was not one.
        out += !ctx.inLink && /[a-zA-Z0-9.+_-]$/.test(out) && /^@[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]/.test(v.slice(i)) ? "\\@" : "@";
        break;
      default:
        out += c;
    }
  }
  return out;
}

/**
 * `[` only starts something when the bracket could close into a link, image, footnote call,
 * definition or task marker. Prose such as "[Draft: …]" or "[sic]" is left alone.
 */
function bracketNeedsEscape(v: string, i: number, ctx: ICtx, nextCh: string): boolean {
  if (ctx.inLink || ctx.label) return true;
  const rest = v.slice(i);
  if (rest[1] === "^") return true;
  if (/^\[[ xX]\](?:\s|$)/.test(rest) && i === 0) return true;
  if (ctx.optimistic) return false;
  // find the matching close bracket inside this text run
  let depth = 0;
  for (let j = i; j < v.length; j++) {
    const c = v[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "[") depth++;
    else if (c === "]") {
      depth--;
      if (depth === 0) {
        const after = j + 1 < v.length ? v[j + 1] : nextCh;
        if (after === "(" || after === "[" || after === ":" || after === "!") return true;
        const label = v.slice(i + 1, j).trim().replace(/[ \t\r\n]+/g, " ").toLowerCase().toUpperCase();
        return currentRefLabels.has(label);
      }
    }
  }
  return true; // the closing bracket is in another node: be conservative
}

let currentRefLabels = new Set<string>();

/** Labels are kept as raw source text by the parser, so they are emitted verbatim. */
function escapeLabel(s: string): string {
  return s;
}

function destination(url: string, angle = false): string {
  if (url === "") return "<>";
  if (angle || /[\s<>]/.test(url) || /[\x00-\x1f\x7f]/.test(url) || !balancedParens(url)) {
    return "<" + url.replace(/([<>\\])/g, "\\$1").replace(/\n/g, "%0A") + ">";
  }
  return url.replace(/\\(?=[!-/:-@[-`{-~])/g, "\\\\").replace(/&(?=#?[a-zA-Z0-9]+;)/g, "\\&");
}

function balancedParens(s: string): boolean {
  let d = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\") {
      i++;
      continue;
    }
    if (s[i] === "(") d++;
    else if (s[i] === ")") {
      d--;
      if (d < 0) return false;
    }
  }
  return d === 0;
}

function title(t: string | null | undefined, quote = '"'): string {
  if (t === null || t === undefined) return "";
  const q = quote === "'" || quote === "(" ? quote : '"';
  const close = q === "(" ? ")" : q;
  const escaped = t.replace(/\\(?=[!-/:-@[-`{-~])/g, "\\\\").replace(new RegExp("[" + (q === "(" ? "()" : q) + "]", "g"), "\\$&");
  return " " + q + escaped.replace(/&(?=#?[a-zA-Z0-9]+;)/g, "\\&") + close;
}
