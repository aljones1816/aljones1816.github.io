/**
 * Copied from the Phase A prototype (studio/prototypes/editors/src/pm/), where its fidelity tests live.
 * Markdown ⇄ ProseMirror for the direct-ProseMirror candidate. ~300 lines, no dependencies
 * beyond prosemirror-model and @survey-studio/render (our own parser/serializer).
 *
 *   markdownToDoc(body)  parse → AST → PM doc (each top-level block remembers its source)
 *   docToMarkdown(doc)   PM doc → AST → serialize (unchanged blocks emitted from source)
 */
import type { Mark, Node as PMNode } from "prosemirror-model";
import { blockSources, createPreserver, parseBlocks, serialize, type MdNode, type BlockSource } from "@survey-studio/render";
import { schema } from "./schema.ts";

const J = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
const P = <T>(s: string | null | undefined, d: T): T => (s ? (JSON.parse(s) as T) : d);

// ---------------- AST → PM ----------------

export function markdownToDoc(body: string): PMNode {
  const lead = /^\n*/.exec(body)![0];
  const parsed = parseBlocks(body);
  const sources = blockSources(body, parsed.tree);
  const blocks = (parsed.tree.children ?? []).map((n, i) => blockToPM(n, sources[i]));
  if (!blocks.length) blocks.push(schema.node("paragraph"));
  return schema.node("doc", { lead }, blocks);
}

function blockToPM(n: MdNode, source?: BlockSource): PMNode {
  const src = source ? JSON.stringify(source) : null;
  const style = J(n.style);
  const kids = () => (n.children ?? []).map((c) => blockToPM(c));
  switch (n.type) {
    case "paragraph":
      return schema.node("paragraph", { src }, inlinesToPM(n.children ?? []));
    case "heading":
      return schema.node("heading", { depth: n.depth, src, style }, inlinesToPM(n.children ?? []));
    case "blockquote":
      return schema.node("blockquote", { src }, ensureBlocks(kids()));
    case "list": {
      const items = (n.children ?? []).map((it) =>
        schema.node("list_item", { checked: it.checked ?? null, spread: !!it.spread }, (it.children ?? []).map((c) => blockToPM(c))),
      );
      return n.ordered
        ? schema.node("ordered_list", { start: n.start ?? 1, spread: !!n.spread, src, style }, items)
        : schema.node("bullet_list", { spread: !!n.spread, src, style }, items);
    }
    case "code":
      return schema.node("code_block", { lang: n.lang ?? null, meta: n.meta ?? null, src, style }, n.value ? schema.text(n.value) : []);
    case "math":
      return schema.node("math_block", { meta: n.meta ?? null, src, style }, n.value ? schema.text(n.value) : []);
    case "thematicBreak":
      return schema.node("thematic_break", { src, style });
    case "html":
      return schema.node("html_block", { value: n.value ?? "", src });
    case "definition":
      return schema.node("definition", { identifier: n.identifier, label: n.label, url: n.url, title: n.title ?? null, src });
    case "footnoteDefinition":
      return schema.node("footnote_definition", { identifier: n.identifier, label: n.label, src }, ensureBlocks(kids()));
    case "table":
      return schema.node(
        "table",
        { align: JSON.stringify(n.align ?? []), src, style },
        (n.children ?? []).map((row) => schema.node("table_row", null, (row.children ?? []).map((cell) => schema.node("table_cell", null, inlinesToPM(cell.children ?? []))))),
      );
    case "containerDirective":
      return schema.node("container_directive", { name: n.name, attributes: JSON.stringify(n.attributes ?? []), label: n.rawLabel ?? null, src, style }, ensureBlocks(kids()));
    case "leafDirective":
      return schema.node("leaf_directive", { name: n.name, attributes: JSON.stringify(n.attributes ?? []), label: n.rawLabel ?? null, src });
  }
  // Should not happen; keep the content visible as raw source rather than dropping it.
  return schema.node("html_block", { value: n.value ?? `<!-- unsupported node ${n.type} -->`, src });
}

function ensureBlocks(nodes: PMNode[]): PMNode[] {
  return nodes.length ? nodes : [schema.node("paragraph")];
}

function inlinesToPM(nodes: MdNode[], marks: readonly Mark[] = []): PMNode[] {
  const out: PMNode[] = [];
  for (const n of nodes) {
    switch (n.type) {
      case "text":
        if (n.value) out.push(schema.text(n.value, marks));
        break;
      case "emphasis":
        out.push(...inlinesToPM(n.children ?? [], schema.marks.em.create({ style: J(n.style) }).addToSet(marks)));
        break;
      case "strong":
        out.push(...inlinesToPM(n.children ?? [], schema.marks.strong.create({ style: J(n.style) }).addToSet(marks)));
        break;
      case "delete":
        out.push(...inlinesToPM(n.children ?? [], schema.marks.strike.create().addToSet(marks)));
        break;
      case "inlineCode":
        if (n.value) out.push(schema.text(n.value, schema.marks.code.create({ style: J(n.style) }).addToSet(marks)));
        break;
      case "link":
      case "linkReference": {
        const ref = n.type === "linkReference" ? J({ referenceType: n.referenceType, label: n.label, identifier: n.identifier }) : null;
        out.push(...inlinesToPM(n.children ?? [], schema.marks.link.create({ url: n.url ?? "", title: n.title ?? null, ref, style: J(n.style) }).addToSet(marks)));
        break;
      }
      case "image":
      case "imageReference": {
        const ref = n.type === "imageReference" ? J({ referenceType: n.referenceType, label: n.label, identifier: n.identifier }) : null;
        out.push(schema.node("image", { url: n.url ?? "", alt: n.alt ?? "", title: n.title ?? null, ref, style: J(n.style) }, undefined, marks));
        break;
      }
      case "break":
        out.push(schema.node("hard_break", { style: J(n.style) }, undefined, marks));
        break;
      case "footnoteReference":
        out.push(schema.node("footnote_ref", { identifier: n.identifier, label: n.label }, undefined, marks));
        break;
      case "inlineMath":
        out.push(schema.node("inline_math", { value: n.value ?? "" }, undefined, marks));
        break;
      case "html":
        out.push(schema.node("inline_html", { value: n.value ?? "" }, undefined, marks));
        break;
      default:
        out.push(schema.node("inline_html", { value: n.value ?? "" }, undefined, marks));
    }
  }
  return out;
}

// ---------------- PM → AST ----------------

// ProseMirror nodes are immutable and unchanged blocks keep their identity across transactions,
// so per-block results can be cached by node object: serialization cost then scales with the
// number of edited blocks, not with document length.
const treeCache = new WeakMap<PMNode, MdNode>();

export function docToTree(doc: PMNode): MdNode {
  const children: MdNode[] = [];
  doc.forEach((b) => {
    let md = treeCache.get(b);
    if (!md) treeCache.set(b, (md = blockToMd(b)));
    children.push(md);
  });
  return { type: "root", children };
}

function blockToMd(b: PMNode): MdNode {
  const a = b.attrs;
  const style = P<MdNode["style"]>(a.style, undefined);
  const kids = () => {
    const out: MdNode[] = [];
    b.forEach((c) => out.push(blockToMd(c)));
    return out;
  };
  const withStyle = (n: MdNode) => (style ? { ...n, style } : n);
  switch (b.type.name) {
    case "paragraph":
      return { type: "paragraph", children: inlinesToMd(b) };
    case "heading":
      return withStyle({ type: "heading", depth: a.depth, children: inlinesToMd(b) });
    case "blockquote":
      return { type: "blockquote", children: kids() };
    case "bullet_list":
    case "ordered_list": {
      const items: MdNode[] = [];
      b.forEach((it) => {
        const ch: MdNode[] = [];
        it.forEach((c) => ch.push(blockToMd(c)));
        items.push({ type: "listItem", spread: a.spread, checked: it.attrs.checked, children: ch });
      });
      return withStyle({ type: "list", ordered: b.type.name === "ordered_list", start: b.type.name === "ordered_list" ? a.start : null, spread: a.spread, children: items });
    }
    case "code_block":
      return withStyle({ type: "code", lang: a.lang, meta: a.meta, value: b.textContent });
    case "math_block":
      return withStyle({ type: "math", meta: a.meta, value: b.textContent });
    case "thematic_break":
      return withStyle({ type: "thematicBreak" });
    case "html_block":
      return { type: "html", value: a.value };
    case "definition":
      return { type: "definition", identifier: a.identifier, label: a.label, url: a.url, title: a.title };
    case "footnote_definition":
      return { type: "footnoteDefinition", identifier: a.identifier, label: a.label, children: kids() };
    case "table": {
      const rows: MdNode[] = [];
      b.forEach((row) => {
        const cells: MdNode[] = [];
        row.forEach((cell) => cells.push({ type: "tableCell", children: inlinesToMd(cell) }));
        rows.push({ type: "tableRow", children: cells });
      });
      return withStyle({ type: "table", align: JSON.parse(a.align), children: rows });
    }
    case "container_directive":
    case "leaf_directive": {
      const label: string | null = a.label;
      const parsedLabel = label !== null ? (parseBlocks(label).tree.children?.[0]?.children ?? []) : undefined;
      return withStyle({
        type: b.type.name === "container_directive" ? "containerDirective" : "leafDirective",
        name: a.name,
        attributes: JSON.parse(a.attributes),
        rawLabel: label,
        labelChildren: parsedLabel,
        children: b.type.name === "container_directive" ? kids() : [],
      });
    }
  }
  return { type: "html", value: "" };
}

/** Rebuild nested inline marks from ProseMirror's flat mark representation. */
function inlinesToMd(block: PMNode): MdNode[] {
  const root: MdNode = { type: "root", children: [] };
  const stack: Array<{ mark: Mark | null; node: MdNode }> = [{ mark: null, node: root }];
  // Default nesting follows CommonMark's reading of `***x***` (<em><strong>). Marks that are already
  // open stay outermost, so `*a **b** c*` rebuilds as em[a, strong[b], c], not three fragments.
  const order = ["link", "em", "strong", "strike", "code"];
  block.forEach((child) => {
    const rank = (m: Mark) => {
      const open = stack.findIndex((s) => s.mark?.eq(m));
      return open > 0 ? open - 100 : order.indexOf(m.type.name);
    };
    const marks = [...child.marks].sort((x, y) => rank(x) - rank(y));
    // close marks no longer active
    let keep = 1;
    while (keep < stack.length && keep - 1 < marks.length && stack[keep].mark!.eq(marks[keep - 1])) keep++;
    stack.length = keep;
    for (let i = keep - 1; i < marks.length; i++) {
      const m = marks[i];
      if (m.type.name === "code") continue;
      const node = markNode(m);
      stack[stack.length - 1].node.children!.push(node);
      stack.push({ mark: m, node });
    }
    const target = stack[stack.length - 1].node.children!;
    const code = child.marks.find((m) => m.type.name === "code");
    if (child.isText) {
      if (code) target.push({ type: "inlineCode", value: child.text!, ...(code.attrs.style ? { style: JSON.parse(code.attrs.style) } : {}) });
      else {
        const last = target[target.length - 1];
        if (last?.type === "text") last.value += child.text!;
        else target.push({ type: "text", value: child.text! });
      }
      return;
    }
    const a = child.attrs;
    switch (child.type.name) {
      case "image": {
        const ref = P<{ referenceType: MdNode["referenceType"]; label: string; identifier: string } | null>(a.ref, null);
        const n: MdNode = ref
          ? { type: "imageReference", url: a.url, title: a.title, alt: a.alt, referenceType: ref.referenceType, label: ref.label, identifier: ref.identifier }
          : { type: "image", url: a.url, title: a.title, alt: a.alt };
        if (a.style) n.style = JSON.parse(a.style);
        target.push(n);
        break;
      }
      case "hard_break":
        target.push({ type: "break", ...(a.style ? { style: JSON.parse(a.style) } : {}) });
        break;
      case "footnote_ref":
        target.push({ type: "footnoteReference", identifier: a.identifier, label: a.label });
        break;
      case "inline_math":
        target.push({ type: "inlineMath", value: a.value });
        break;
      case "inline_html":
        target.push({ type: "html", value: a.value });
        break;
    }
  });
  return root.children!;
}

function markNode(m: Mark): MdNode {
  const style = m.attrs.style ? JSON.parse(m.attrs.style) : undefined;
  switch (m.type.name) {
    case "em":
      return { type: "emphasis", children: [], ...(style ? { style } : {}) };
    case "strong":
      return { type: "strong", children: [], ...(style ? { style } : {}) };
    case "strike":
      return { type: "delete", children: [] };
    case "link": {
      const ref = m.attrs.ref ? JSON.parse(m.attrs.ref) : null;
      const base: MdNode = ref
        ? { type: "linkReference", url: m.attrs.url, title: m.attrs.title, referenceType: ref.referenceType, label: ref.label, identifier: ref.identifier, children: [] }
        : { type: "link", url: m.attrs.url, title: m.attrs.title, children: [] };
      if (style) base.style = style;
      return base;
    }
  }
  return { type: "emphasis", children: [] };
}

export interface SerializeStats {
  preserved: number;
  reserialized: number;
}

const keepCache = new WeakMap<PMNode, { sig: string; r: BlockSource | undefined }>();

/** PM doc → Markdown body. Unchanged top-level blocks are emitted from their remembered source. */
export function docToMarkdown(doc: PMNode, stats?: SerializeStats): string {
  const tree = docToTree(doc);
  const ctx = { refs: new Map(), footnotes: new Set<string>() };
  // document-level link definitions and footnotes, needed to re-parse block sources faithfully
  for (const n of tree.children ?? []) {
    if (n.type === "definition") ctx.refs.set(n.identifier!, { url: n.url!, title: n.title ?? null, label: n.label! });
    if (n.type === "footnoteDefinition") ctx.footnotes.add(n.identifier!);
  }
  const blocks: PMNode[] = [];
  doc.forEach((b) => blocks.push(b));
  const preserve = createPreserver(ctx, (_n, i) => (blocks[i].attrs.src ? JSON.parse(blocks[i].attrs.src) : undefined));
  const sig = JSON.stringify([...ctx.refs], null) + JSON.stringify([...ctx.footnotes]);
  const out = serialize(tree, {
    preserve: (n, i) => {
      const b = blocks[i];
      const hit = keepCache.get(b);
      let r: BlockSource | undefined;
      if (hit && hit.sig === sig) r = hit.r;
      else keepCache.set(b, { sig, r: (r = preserve(n, i)) });
      if (stats) r ? stats.preserved++ : stats.reserialized++;
      return r;
    },
  });
  return (doc.attrs.lead ?? "") + out;
}
