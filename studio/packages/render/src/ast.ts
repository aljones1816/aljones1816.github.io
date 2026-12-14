/**
 * The Survey Studio document AST. Node shapes follow mdast (https://github.com/syntax-tree/mdast)
 * so the vocabulary is familiar and portable, but this package owns the parser, serializer and
 * renderer; there is no runtime dependency on the unified ecosystem.
 *
 * Source-style hints that CommonMark treats as insignificant (bullet character, fence length,
 * ATX vs setext, emphasis marker...) are kept in `style` so the serializer can reproduce them.
 * `pos` holds 0-based [startLine, endLine] (inclusive) for block nodes.
 */

export type Attr = [key: string, value: string | null];

export interface MdNode {
  type: string;
  children?: MdNode[];
  value?: string;
  pos?: [number, number];
  style?: Record<string, string | number | boolean | undefined>;
  // Node-specific fields (kept loose on purpose; see the per-type docs in FORMAT.md):
  depth?: number; // heading
  ordered?: boolean; // list
  start?: number | null; // list
  spread?: boolean; // list, listItem
  checked?: boolean | null; // listItem
  lang?: string | null; // code
  meta?: string | null; // code, math
  url?: string; // link, image, definition
  title?: string | null; // link, image, definition
  alt?: string; // image
  identifier?: string; // definition, footnote*, *Reference
  label?: string; // definition, footnote*, *Reference (raw label text)
  referenceType?: "full" | "collapsed" | "shortcut";
  align?: Array<"left" | "right" | "center" | null>; // table
  name?: string; // directives
  attributes?: Attr[]; // directives (ordered, duplicates allowed for `class`)
  labelChildren?: MdNode[]; // directives: parsed [label]
  rawLabel?: string | null; // directives: label source text
}

export const isParent = (n: MdNode): n is MdNode & { children: MdNode[] } => Array.isArray(n.children);

export function textContent(n: MdNode): string {
  if (n.type === "text" || n.type === "inlineCode" || n.type === "inlineMath") return n.value ?? "";
  if (n.type === "image" || n.type === "imageReference") return n.alt ?? "";
  if (n.type === "break") return "\n";
  return (n.children ?? []).map(textContent).join("");
}

export function attr(n: MdNode, key: string): string | null | undefined {
  const found = (n.attributes ?? []).filter(([k]) => k === key);
  if (!found.length) return undefined;
  if (key === "class") return found.map(([, v]) => v ?? "").join(" ");
  return found[found.length - 1][1];
}
