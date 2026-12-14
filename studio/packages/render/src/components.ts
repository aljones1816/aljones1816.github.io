/**
 * The curated component set (STUDIO_SPEC §7). Each component is a generic directive with a
 * schema: allowed attributes, content model, validation and an HTML renderer. FORMAT.md is the
 * human-readable version of this file; test/components.test.ts keeps them honest.
 */
import type { MdNode } from "./ast.ts";
import { attr, textContent } from "./ast.ts";
import { chartData, chartSvg, CHART_TYPES, type ChartSpec } from "./chart.ts";
import type { HtmlRenderer } from "./html.ts";
import { escapeAttr } from "./util.ts";

export type Level = "error" | "warning";
export interface Diagnostic {
  level: Level;
  message: string;
  line?: number;
  directive?: string;
}

export interface MediaInfo {
  src?: string;
  width?: number;
  height?: number;
  srcset?: string;
}

export interface Resolvers {
  /** Studio media (`/media/<id>/<file>`): intrinsic size and responsive variants. */
  media?: (src: string) => MediaInfo | undefined;
  project?: (id: string) => { title: string; description?: string; href: string } | undefined;
  article?: (slug: string) => { title: string; description?: string; href: string; date?: string } | undefined;
  terrain?: (study: string) => { title: string; alt: string; src: string } | undefined;
}

interface AttrSpec {
  values?: readonly string[];
  required?: boolean;
  default?: string;
  pattern?: RegExp;
  boolean?: boolean;
  doc: string;
}

export interface ComponentSpec {
  name: string;
  kind: "container" | "leaf";
  title: string;
  description: string;
  label?: "none" | "optional" | "required";
  labelDoc?: string;
  attrs: Record<string, AttrSpec>;
  validate?: (node: MdNode, d: (msg: string, level?: Level) => void, r: Resolvers) => void;
  render: (node: MdNode, r: HtmlRenderer, ctx: RenderCtx) => string;
}

export interface RenderCtx {
  resolvers: Resolvers;
  nextId: (prefix: string) => string;
}

const LAYOUT3 = ["normal", "wide", "full"] as const;

// ---------- content-model helpers ----------
/** A paragraph that contains only images (and whitespace / soft breaks). */
export function imageParagraph(n: MdNode | undefined): MdNode[] | null {
  if (!n || n.type !== "paragraph") return null;
  const imgs: MdNode[] = [];
  for (const c of n.children ?? []) {
    if (c.type === "image" || c.type === "imageReference") imgs.push(c);
    else if (c.type === "text" && /^\s*$/.test(c.value ?? "")) continue;
    else if (c.type === "break") continue;
    else return null;
  }
  return imgs.length ? imgs : null;
}

function splitMedia(node: MdNode): { images: MdNode[]; rest: MdNode[] } {
  const images: MdNode[] = [];
  const kids = node.children ?? [];
  let i = 0;
  for (; i < kids.length; i++) {
    const imgs = imageParagraph(kids[i]);
    if (!imgs) break;
    images.push(...imgs);
  }
  return { images, rest: kids.slice(i) };
}

function layoutClass(block: string, layout: string | null | undefined) {
  // Values reaching here are already restricted to the component's allowlist (renderDirective);
  // escaped anyway so attribute output is safe by construction.
  if (!layout || layout === "normal") return "";
  const l = escapeAttr(layout);
  return ` ${block}--${l} layout--${l}`;
}

function img(r: HtmlRenderer, n: MdNode, extra = "", sizes: string | null = null) {
  const prev = r.sizes;
  r.sizes = sizes;
  try {
    return r.inline(n).replace(/^<img/, `<img${extra}`);
  } finally {
    r.sizes = prev;
  }
}

/** `sizes` for responsive images by layout (approximate rendered widths; see components.css). */
export const SIZES = {
  normal: "(min-width: 46rem) 42rem, 100vw",
  wide: "(min-width: 56rem) 52rem, 100vw",
  full: "100vw",
  half: "(min-width: 600px) 26rem, 100vw",
  third: "(min-width: 600px) 17rem, 100vw",
} as const;
const sizesFor = (layout: string | null | undefined) => (layout === "wide" ? SIZES.wide : layout === "full" ? SIZES.full : SIZES.normal);

function caption(r: HtmlRenderer, blocks: MdNode[], credit?: string | null, cls = ""): string {
  if (!blocks.length && !credit) return "";
  let inner: string;
  if (blocks.length === 1 && blocks[0].type === "paragraph") inner = r.inlines(blocks[0].children ?? []);
  else inner = r.blocks(blocks);
  if (credit) inner += `${inner ? " " : ""}<span class="credit">${r.text(credit)}</span>`;
  return `<figcaption${cls ? ` class="${cls}"` : ""}>${inner}</figcaption>`;
}

const captionOnly = (rest: MdNode[], d: (m: string, l?: Level) => void) => {
  for (const b of rest) if (b.type !== "paragraph") d(`caption may only contain paragraphs (found ${b.type})`);
};

// ---------- registry ----------
export const COMPONENTS: ComponentSpec[] = [
  {
    name: "figure",
    kind: "container",
    title: "Image with caption",
    description: "One image, optional caption and credit; normal, wide or full-bleed.",
    attrs: {
      layout: { values: LAYOUT3, default: "normal", doc: "Reading width, wide (breaks out of the text column) or full (edge to edge)." },
      credit: { doc: "Photographer / source credit, shown after the caption." },
    },
    validate(node, d) {
      const { images, rest } = splitMedia(node);
      if (images.length !== 1) d(`figure needs exactly one image (found ${images.length})`);
      for (const i of images) if (!(i.alt ?? "").trim()) d("image has no alt text", "warning");
      captionOnly(rest, d);
    },
    render(node, r) {
      const { images, rest } = splitMedia(node);
      const layout = attr(node, "layout");
      return `<figure class="figure${layoutClass("figure", layout)}">\n${images.map((i) => img(r, i, "", sizesFor(layout))).join("\n")}\n${caption(r, rest, attr(node, "credit"))}\n</figure>`.replace(/\n\n/g, "\n");
    },
  },
  {
    name: "compare",
    kind: "container",
    title: "Side-by-side comparison",
    description: "Two images shown side by side (stacked on small screens); image titles become labels.",
    attrs: {
      layout: { values: ["normal", "wide"], default: "wide", doc: "Width of the pair." },
    },
    validate(node, d) {
      const { images, rest } = splitMedia(node);
      if (images.length !== 2) d(`compare needs exactly two images (found ${images.length})`);
      for (const i of images) if (!(i.alt ?? "").trim()) d("image has no alt text", "warning");
      captionOnly(rest, d);
    },
    render(node, r) {
      const { images, rest } = splitMedia(node);
      const layout = attr(node, "layout") ?? "wide";
      const items = images
        .map((i) => {
          const label = i.title ? `<figcaption class="compare__label">${r.text(i.title)}</figcaption>` : "";
          return `<figure class="compare__item">${img(r, { ...i, title: null }, "", layout === "wide" ? SIZES.half : "(min-width: 600px) 21rem, 100vw")}${label}</figure>`;
        })
        .join("\n");
      return `<figure class="compare${layoutClass("compare", layout)}">\n<div class="compare__pair">\n${items}\n</div>\n${caption(r, rest)}\n</figure>`.replace(/\n\n/g, "\n");
    },
  },
  {
    name: "gallery",
    kind: "container",
    title: "Photo gallery",
    description: "A grid of two or more images with an optional shared caption.",
    attrs: {
      layout: { values: LAYOUT3, default: "wide", doc: "Width of the grid." },
      columns: { values: ["2", "3", "4"], default: "3", doc: "Columns on wide screens (2 on phones)." },
    },
    validate(node, d) {
      const { images, rest } = splitMedia(node);
      if (images.length < 2) d(`gallery needs at least two images (found ${images.length})`);
      if (images.length > 24) d("gallery has more than 24 images", "warning");
      for (const i of images) if (!(i.alt ?? "").trim()) d("image has no alt text", "warning");
      captionOnly(rest, d);
    },
    render(node, r) {
      const { images, rest } = splitMedia(node);
      const layout = attr(node, "layout") ?? "wide";
      const cols = attr(node, "columns") ?? "3";
      const n = Number(cols) || 3;
      const width = layout === "full" ? "100vw" : layout === "wide" ? "52rem" : "42rem";
      const gallerySizes = `(min-width: 600px) calc(${width} / ${n}), 50vw`;
      const items = images.map((i) => `<li>${img(r, i, ' loading="lazy"', gallerySizes)}</li>`).join("\n");
      return `<figure class="gallery gallery--cols-${escapeAttr(cols)}${layoutClass("gallery", layout)}">\n<ul class="gallery__grid" role="list">\n${items}\n</ul>\n${caption(r, rest)}\n</figure>`.replace(/\n\n/g, "\n");
    },
  },
  {
    name: "inset",
    kind: "container",
    title: "Image and prose",
    description: "An image beside a passage of prose (image left or right); stacks on small screens.",
    attrs: {
      side: { values: ["left", "right"], default: "left", doc: "Which side the image sits on." },
      size: { values: ["third", "half"], default: "third", doc: "Image share of the composition width." },
    },
    validate(node, d) {
      const kids = node.children ?? [];
      const first = imageParagraph(kids[0]);
      if (!first || first.length !== 1) d("inset must start with a paragraph containing exactly one image");
      if (kids.length < 2) d("inset needs prose after the image");
      for (const b of kids.slice(1)) {
        if (!["paragraph", "list", "blockquote", "heading"].includes(b.type)) d(`inset prose may not contain ${b.type}`);
        if (b.type === "heading" && (b.depth ?? 2) < 3) d("headings inside an inset must be level 3 or lower", "warning");
      }
      if (first?.[0] && !(first[0].alt ?? "").trim()) d("image has no alt text", "warning");
    },
    render(node, r) {
      const kids = node.children ?? [];
      const image = imageParagraph(kids[0])?.[0];
      const side = attr(node, "side") ?? "left";
      const size = attr(node, "size") ?? "third";
      const cap = image?.title ? `<figcaption>${r.text(image.title)}</figcaption>` : "";
      const media = image ? `<figure class="inset__media">${img(r, { ...image, title: null }, "", size === "half" ? SIZES.half : SIZES.third)}${cap}</figure>` : "";
      return `<div class="inset inset--${escapeAttr(side)} inset--${escapeAttr(size)}">\n${media}\n<div class="inset__body">\n${r.blocks(kids.slice(image ? 1 : 0))}\n</div>\n</div>`;
    },
  },
  {
    name: "pullquote",
    kind: "container",
    title: "Pull quote",
    description: "A display quotation. Mark `excerpt` when it repeats text from the article.",
    attrs: {
      cite: { doc: "Who said it / where it is from." },
      excerpt: { boolean: true, doc: "The quote repeats body text; hidden from screen readers to avoid reading it twice." },
    },
    validate(node, d) {
      const kids = node.children ?? [];
      if (!kids.length) d("pullquote is empty");
      for (const b of kids) if (b.type !== "paragraph") d(`pullquote may only contain paragraphs (found ${b.type})`);
      if (kids.length > 3) d("pullquote is longer than three paragraphs", "warning");
    },
    render(node, r) {
      const cite = attr(node, "cite");
      const hidden = attr(node, "excerpt") !== undefined ? ' aria-hidden="true"' : "";
      const fc = cite ? `\n<figcaption>${r.text(cite)}</figcaption>` : "";
      return `<figure class="pullquote"${hidden}>\n<blockquote>\n${r.blocks(node.children ?? [])}\n</blockquote>${fc}\n</figure>`;
    },
  },
  {
    name: "fieldnote",
    kind: "container",
    title: "Field note",
    description: "A marginal annotation set apart from the main text: an aside, update or correction.",
    label: "optional",
    labelDoc: "Heading shown above the note (defaults to the kind).",
    attrs: {
      kind: { values: ["note", "update", "correction", "aside"], default: "note", doc: "What sort of annotation this is." },
      date: { pattern: /^\d{4}-\d{2}-\d{2}$/, doc: "Optional ISO date (e.g. for updates)." },
    },
    validate(node, d) {
      if (!(node.children ?? []).length) d("fieldnote is empty");
      for (const b of node.children ?? []) if (b.type === "containerDirective" || b.type === "leafDirective") d("fieldnote may not contain other components");
    },
    render(node, r) {
      const kind = attr(node, "kind") ?? "note";
      const names: Record<string, string> = { note: "Field note", update: "Update", correction: "Correction", aside: "Aside" };
      const label = node.labelChildren?.length ? r.inlines(node.labelChildren) : r.text(names[kind] ?? "Field note");
      const plain = node.labelChildren?.length ? textContent({ type: "x", children: node.labelChildren }) : names[kind] ?? "Field note";
      const date = attr(node, "date");
      const dateHtml = date ? ` <time datetime="${escapeAttr(date)}">${r.text(date)}</time>` : "";
      return `<aside class="fieldnote fieldnote--${escapeAttr(kind)}" aria-label="${escapeAttr(plain)}">\n<p class="fieldnote__label">${label}${dateHtml}</p>\n${r.blocks(node.children ?? [])}\n</aside>`;
    },
  },
  {
    name: "chart",
    kind: "container",
    title: "Chart",
    description: "A static chart drawn from a Markdown table. The table stays in the page as the accessible data.",
    label: "required",
    labelDoc: "Chart title (also the SVG's accessible name).",
    attrs: {
      type: { values: CHART_TYPES, required: true, doc: "bar (horizontal), column, line, area or scatter." },
      x: { doc: "Column used for categories / x values (default: first column)." },
      y: { doc: "Comma-separated value columns (default: every other column)." },
      unit: { doc: "Unit appended to values in labels and the description." },
      "y-min": { pattern: /^-?\d+(\.\d+)?$/, doc: "Force the value-axis minimum." },
      "y-max": { pattern: /^-?\d+(\.\d+)?$/, doc: "Force the value-axis maximum." },
      layout: { values: ["normal", "wide"], default: "normal", doc: "Width of the chart." },
    },
    validate(node, d) {
      const spec = chartSpec(node);
      if (!spec) {
        d("chart must contain exactly one table, optionally followed by caption paragraphs");
        return;
      }
      const { errors } = chartData(spec);
      for (const e of errors) d(e);
      if (!node.labelChildren?.length) d("chart needs a title: :::chart[Title]{type=…}");
    },
    render(node, r, ctx) {
      const spec = chartSpec(node);
      const table = (node.children ?? []).find((c) => c.type === "table");
      const rest = (node.children ?? []).filter((c) => c !== table);
      const layout = attr(node, "layout");
      const title = node.labelChildren?.length ? r.inlines(node.labelChildren) : "";
      let svg = "";
      if (spec) {
        const { data, errors } = chartData(spec);
        if (data && !errors.length) svg = chartSvg(spec, data, ctx.nextId("chart"));
      }
      const cap = rest.length ? " " + (rest.length === 1 ? r.inlines(rest[0].children ?? []) : r.blocks(rest)) : "";
      const tableHtml = table ? r.block(table) : "";
      return `<figure class="chart chart--${escapeAttr(spec?.type ?? "invalid")}${layoutClass("chart", layout)}">\n<figcaption><span class="chart__title">${title}</span>${cap}</figcaption>\n${svg}\n<details class="chart__data">\n<summary>Data</summary>\n${tableHtml}\n</details>\n</figure>`.replace(/\n\n/g, "\n");
    },
  },
  {
    name: "terrain",
    kind: "leaf",
    title: "Terrain study",
    description: "Embeds one of the site's Living Terrain contour studies as a static plate.",
    label: "optional",
    labelDoc: "Caption (defaults to the study's own caption).",
    attrs: {
      study: { required: true, pattern: /^[a-z0-9-]+$/, doc: "Study id, e.g. mount-desert-island-01." },
      layout: { values: LAYOUT3, default: "wide", doc: "Width of the plate." },
    },
    validate(node, d, res) {
      const study = attr(node, "study");
      if (study && res.terrain && !res.terrain(study)) d(`unknown terrain study "${study}"`);
    },
    render(node, r, ctx) {
      const study = attr(node, "study") ?? "";
      const found = ctx.resolvers.terrain?.(study);
      const src = found?.src ?? `/terrain/${encodeURIComponent(study)}/static.svg`;
      const alt = found?.alt ?? `Contour study ${study}`;
      const cap = node.labelChildren?.length ? r.inlines(node.labelChildren) : r.text(found?.title ?? "");
      const layout = attr(node, "layout") ?? "wide";
      return `<figure class="terrain-embed${layoutClass("terrain-embed", layout)}" data-study="${escapeAttr(study)}">\n<img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}" loading="lazy">\n${cap ? `<figcaption>${cap}</figcaption>` : ""}\n</figure>`.replace(/\n\n/g, "\n");
    },
  },
  {
    name: "project",
    kind: "leaf",
    title: "Project reference",
    description: "A reference card linking to one of the site's projects.",
    label: "optional",
    labelDoc: "Overrides the project's title on the card.",
    attrs: { id: { required: true, pattern: /^[a-z0-9-]+$/, doc: "Project id (its file name), e.g. rep-rat." } },
    validate(node, d, res) {
      const id = attr(node, "id");
      if (id && res.project && !res.project(id)) d(`unknown project "${id}"`);
    },
    render(node, r, ctx) {
      const id = attr(node, "id") ?? "";
      const p = ctx.resolvers.project?.(id);
      return refCard(r, "project", "Project", p?.href ?? `/projects/${encodeURIComponent(id)}/`, node, p?.title ?? id, p?.description);
    },
  },
  {
    name: "article",
    kind: "leaf",
    title: "Article reference",
    description: "A reference card linking to another note on the site.",
    label: "optional",
    labelDoc: "Overrides the article's title on the card.",
    attrs: { slug: { required: true, pattern: /^[a-z0-9-]+$/, doc: "Note slug, e.g. make-retries-safe." } },
    validate(node, d, res) {
      const slug = attr(node, "slug");
      if (slug && res.article && !res.article(slug)) d(`unknown article "${slug}"`);
    },
    render(node, r, ctx) {
      const slug = attr(node, "slug") ?? "";
      const a = ctx.resolvers.article?.(slug);
      return refCard(r, "article", "Note", a?.href ?? `/notes/${encodeURIComponent(slug)}/`, node, a?.title ?? slug, a?.description);
    },
  },
];

function refCard(r: HtmlRenderer, kind: string, kindLabel: string, href: string, node: MdNode, title: string, desc?: string) {
  const t = node.labelChildren?.length ? r.inlines(node.labelChildren) : r.text(title);
  const dsc = desc ? `<span class="ref-card__desc">${r.text(desc)}</span>` : "";
  return `<aside class="ref-card ref-card--${kind}" aria-label="${escapeAttr(kindLabel)}"><a class="ref-card__link" href="${escapeAttr(href)}"><span class="ref-card__kind">${r.text(kindLabel)}</span><span class="ref-card__title">${t}</span>${dsc}</a></aside>`;
}

export function chartSpec(node: MdNode): ChartSpec | null {
  const kids = node.children ?? [];
  const tables = kids.filter((c) => c.type === "table");
  if (tables.length !== 1 || kids[0] !== tables[0]) return null;
  if (kids.slice(1).some((c) => c.type !== "paragraph")) return null;
  const table = tables[0];
  const rows = (table.children ?? []).map((row) => (row.children ?? []).map((cell) => textContent(cell).trim()));
  const columns = rows[0] ?? [];
  const x = attr(node, "x") ?? columns[0] ?? "";
  const yAttr = attr(node, "y");
  const y = yAttr ? yAttr.split(",").map((s) => s.trim()).filter(Boolean) : columns.filter((c) => c !== x);
  const type = (attr(node, "type") ?? "column") as ChartSpec["type"];
  const yMin = attr(node, "y-min");
  const yMax = attr(node, "y-max");
  return {
    type: (CHART_TYPES as readonly string[]).includes(type) ? type : "column",
    title: textContent({ type: "x", children: node.labelChildren ?? [] }),
    columns,
    rows: rows.slice(1),
    x,
    y,
    unit: attr(node, "unit") ?? undefined,
    yMin: yMin ? Number(yMin) : undefined,
    yMax: yMax ? Number(yMax) : undefined,
  };
}

export const COMPONENT_MAP = new Map(COMPONENTS.map((c) => [c.name, c]));

/** Validate every directive (recursively) against the registry. */
export function validateDirectives(root: MdNode, resolvers: Resolvers = {}): Diagnostic[] {
  const out: Diagnostic[] = [];
  const walk = (n: MdNode, insideComponent: string | null) => {
    if (n.type === "containerDirective" || n.type === "leafDirective") {
      const spec = COMPONENT_MAP.get(n.name ?? "");
      const line = n.pos ? n.pos[0] + 1 : undefined;
      const d = (message: string, level: Level = "error") => out.push({ level, message: `${n.name}: ${message}`, line, directive: n.name });
      if (!spec) {
        out.push({ level: "error", message: `Unsupported block "${n.name}". It is preserved in the source but not rendered as a component.`, line, directive: n.name });
      } else {
        if ((spec.kind === "container") !== (n.type === "containerDirective")) {
          d(spec.kind === "container" ? `must be a container (:::${n.name} … :::)` : `must be a one-line leaf directive (::${n.name}{…})`);
        }
        if (n.style?.unclosed) d("container is never closed with a matching ::: line");
        if (spec.label === "required" && !n.labelChildren?.length) d("needs a [label]");
        if ((spec.label ?? "none") === "none" && n.rawLabel !== null && n.rawLabel !== undefined) d("does not take a [label]; it will be ignored", "warning");
        const seen = new Set<string>();
        for (const [k, v] of n.attributes ?? []) {
          const a = spec.attrs[k];
          if (!a) {
            d(`unknown attribute "${k}"`, "warning");
            continue;
          }
          if (seen.has(k)) d(`attribute "${k}" is repeated`, "warning");
          seen.add(k);
          if (a.boolean) {
            if (v !== null) d(`"${k}" is a flag and takes no value`, "warning");
            continue;
          }
          if (v === null) {
            d(`attribute "${k}" needs a value`);
            continue;
          }
          if (a.values && !a.values.includes(v)) d(`"${k}" must be one of ${a.values.join(", ")} (got "${v}")`);
          if (a.pattern && !a.pattern.test(v)) d(`"${k}" has an invalid value "${v}"`);
        }
        for (const [k, a] of Object.entries(spec.attrs)) if (a.required && !seen.has(k)) d(`missing required attribute "${k}"`);
        spec.validate?.(n, d, resolvers);
        if (insideComponent && spec.kind === "container") d(`may not be nested inside ${insideComponent}`);
      }
      for (const c of n.children ?? []) walk(c, n.name ?? insideComponent);
      return;
    }
    for (const c of n.children ?? []) walk(c, insideComponent);
  };
  walk(root, null);
  return out;
}

/**
 * The attributes a renderer is allowed to see: only those the component declares, and only values
 * that pass its allowlist (`values`) or `pattern`; an invalid value is dropped so the renderer falls
 * back to the default. Validation reports the problem; rendering never depends on it having run.
 */
export function allowedAttributes(spec: ComponentSpec, attrs: MdNode["attributes"]): NonNullable<MdNode["attributes"]> {
  const out: NonNullable<MdNode["attributes"]> = [];
  for (const [k, v] of attrs ?? []) {
    const a = Object.prototype.hasOwnProperty.call(spec.attrs, k) ? spec.attrs[k] : undefined;
    if (!a) continue;
    if (a.boolean) {
      out.push([k, null]);
      continue;
    }
    if (v === null) continue;
    if (a.values && !a.values.includes(v)) continue;
    if (a.pattern && !a.pattern.test(v)) continue;
    out.push([k, v]);
  }
  return out;
}

export function renderDirective(node: MdNode, r: HtmlRenderer, ctx: RenderCtx): string | undefined {
  const spec = COMPONENT_MAP.get(node.name ?? "");
  if (!spec) return undefined;
  if ((spec.kind === "container") !== (node.type === "containerDirective")) return undefined;
  return spec.render({ ...node, attributes: allowedAttributes(spec, node.attributes) }, r, ctx);
}
