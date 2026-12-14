/**
 * Copied from the Phase A prototype (studio/prototypes/editors/src/pm/), where its fidelity tests live.
 * ProseMirror schema for the Survey Studio format. It mirrors the AST in
 * @survey-studio/render one-to-one, so conversion is a structural walk, not a translation.
 *
 * Every block node has a `src` attribute: the exact Markdown it was loaded from plus the
 * whitespace after it (JSON string, or null). The serializer emits a block from `src` when its
 * content is unchanged, which is what makes unedited blocks byte-identical (see preserve.ts).
 * Style hints that CommonMark considers insignificant are carried in `style` attrs (JSON).
 */
import { Schema, type NodeSpec, type MarkSpec } from "prosemirror-model";

const src = { src: { default: null as string | null } };
const style = { style: { default: null as string | null } };

const nodes: Record<string, NodeSpec> = {
  doc: { content: "block+", attrs: { lead: { default: "" } } },
  text: { group: "inline" },

  paragraph: {
    group: "block",
    content: "inline*",
    attrs: { ...src },
    parseDOM: [{ tag: "p" }],
    toDOM: () => ["p", 0],
  },
  heading: {
    group: "block",
    content: "inline*",
    defining: true,
    attrs: { depth: { default: 2 }, ...src, ...style },
    parseDOM: [1, 2, 3, 4, 5, 6].map((d) => ({ tag: "h" + d, attrs: { depth: d } })),
    toDOM: (n) => ["h" + n.attrs.depth, 0],
  },
  blockquote: {
    group: "block",
    content: "block+",
    defining: true,
    attrs: { ...src },
    parseDOM: [{ tag: "blockquote" }],
    toDOM: () => ["blockquote", 0],
  },
  bullet_list: {
    group: "block",
    content: "list_item+",
    attrs: { spread: { default: false }, ...src, ...style },
    parseDOM: [{ tag: "ul" }],
    toDOM: () => ["ul", 0],
  },
  ordered_list: {
    group: "block",
    content: "list_item+",
    attrs: { start: { default: 1 }, spread: { default: false }, ...src, ...style },
    parseDOM: [{ tag: "ol", getAttrs: (d) => ({ start: Number((d as HTMLElement).getAttribute("start") ?? 1) }) }],
    toDOM: (n) => ["ol", n.attrs.start === 1 ? {} : { start: n.attrs.start }, 0],
  },
  list_item: {
    content: "block*",
    defining: true,
    attrs: { checked: { default: null as boolean | null }, spread: { default: false } },
    parseDOM: [{ tag: "li" }],
    toDOM: (n) => ["li", n.attrs.checked === null ? {} : { "data-checked": String(n.attrs.checked), class: "task" }, 0],
  },
  code_block: {
    group: "block",
    content: "text*",
    marks: "",
    code: true,
    defining: true,
    attrs: { lang: { default: null as string | null }, meta: { default: null as string | null }, ...src, ...style },
    parseDOM: [{ tag: "pre", preserveWhitespace: "full" }],
    toDOM: (n) => ["pre", { "data-lang": n.attrs.lang ?? "" }, ["code", 0]],
  },
  math_block: {
    group: "block",
    content: "text*",
    marks: "",
    code: true,
    attrs: { meta: { default: null as string | null }, ...src, ...style },
    toDOM: () => ["pre", { class: "math-source" }, ["code", 0]],
  },
  thematic_break: {
    group: "block",
    attrs: { ...src, ...style },
    parseDOM: [{ tag: "hr" }],
    toDOM: () => ["hr"],
  },
  html_block: {
    group: "block",
    atom: true,
    attrs: { value: { default: "" }, ...src },
    toDOM: (n) => ["pre", { class: "raw-html", "data-raw": "html" }, n.attrs.value],
  },
  definition: {
    group: "block",
    atom: true,
    attrs: { identifier: { default: "" }, label: { default: "" }, url: { default: "" }, title: { default: null as string | null }, ...src },
    toDOM: (n) => ["p", { class: "definition" }, `[${n.attrs.label}]: ${n.attrs.url}`],
  },
  footnote_definition: {
    group: "block",
    content: "block+",
    attrs: { identifier: { default: "" }, label: { default: "" }, ...src },
    toDOM: (n) => ["div", { class: "footnote-def", "data-label": n.attrs.label }, 0],
  },
  table: {
    group: "block",
    content: "table_row+",
    isolating: true,
    attrs: { align: { default: "[]" }, ...src, ...style },
    parseDOM: [{ tag: "table" }],
    toDOM: () => ["table", ["tbody", 0]],
  },
  table_row: { content: "table_cell+", parseDOM: [{ tag: "tr" }], toDOM: () => ["tr", 0] },
  table_cell: { content: "inline*", isolating: true, parseDOM: [{ tag: "td" }, { tag: "th" }], toDOM: () => ["td", 0] },
  /** Generic container directive. Known names get a node view (figure, pullquote, …). */
  container_directive: {
    group: "block",
    content: "block+",
    defining: true,
    isolating: true,
    attrs: { name: { default: "" }, attributes: { default: "[]" }, label: { default: null as string | null }, ...src, ...style },
    toDOM: (n) => ["div", { class: "directive", "data-directive": n.attrs.name }, 0],
  },
  /** Generic leaf directive (terrain, project, article, unknown). Label is Markdown text. */
  leaf_directive: {
    group: "block",
    atom: true,
    attrs: { name: { default: "" }, attributes: { default: "[]" }, label: { default: null as string | null }, ...src },
    toDOM: (n) => ["div", { class: "leaf-directive", "data-directive": n.attrs.name }, `::${n.attrs.name}`],
  },

  // ---- inline ----
  image: {
    group: "inline",
    inline: true,
    atom: true,
    draggable: true,
    attrs: {
      url: { default: "" },
      alt: { default: "" },
      title: { default: null as string | null },
      ref: { default: null as string | null }, // JSON {referenceType,label,identifier} for image references
      ...style,
    },
    parseDOM: [{ tag: "img[src]", getAttrs: (d) => ({ url: (d as HTMLElement).getAttribute("src"), alt: (d as HTMLElement).getAttribute("alt") ?? "", title: (d as HTMLElement).getAttribute("title") }) }],
    toDOM: (n) => ["img", { src: n.attrs.url, alt: n.attrs.alt, title: n.attrs.title ?? undefined }],
  },
  hard_break: {
    group: "inline",
    inline: true,
    selectable: false,
    attrs: { ...style },
    parseDOM: [{ tag: "br" }],
    toDOM: () => ["br"],
  },
  footnote_ref: {
    group: "inline",
    inline: true,
    atom: true,
    attrs: { identifier: { default: "" }, label: { default: "" } },
    toDOM: (n) => ["sup", { class: "fn-ref" }, n.attrs.label],
  },
  inline_math: {
    group: "inline",
    inline: true,
    atom: true,
    attrs: { value: { default: "" } },
    toDOM: (n) => ["code", { class: "inline-math" }, n.attrs.value],
  },
  inline_html: {
    group: "inline",
    inline: true,
    atom: true,
    attrs: { value: { default: "" } },
    toDOM: (n) => ["code", { class: "inline-html" }, n.attrs.value],
  },
};

const marks: Record<string, MarkSpec> = {
  link: {
    attrs: { url: { default: "" }, title: { default: null as string | null }, ref: { default: null as string | null }, ...style },
    inclusive: false,
    parseDOM: [{ tag: "a[href]", getAttrs: (d) => ({ url: (d as HTMLElement).getAttribute("href"), title: (d as HTMLElement).getAttribute("title") }) }],
    toDOM: (m) => ["a", { href: m.attrs.url, title: m.attrs.title ?? undefined }, 0],
  },
  em: { attrs: { ...style }, parseDOM: [{ tag: "em" }, { tag: "i" }], toDOM: () => ["em", 0] },
  strong: { attrs: { ...style }, parseDOM: [{ tag: "strong" }, { tag: "b" }], toDOM: () => ["strong", 0] },
  strike: { parseDOM: [{ tag: "del" }, { tag: "s" }], toDOM: () => ["del", 0] },
  code: { attrs: { ...style }, excludes: "_", code: true, parseDOM: [{ tag: "code" }], toDOM: () => ["code", 0] },
};

export const schema = new Schema({ nodes, marks });
