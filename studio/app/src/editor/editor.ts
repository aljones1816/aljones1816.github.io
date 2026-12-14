/**
 * Rich editor: ProseMirror core + our converter (Phase A), evolved for the studio:
 * WYSIWYG node views that look like the published components at rest and show their controls
 * on hover, focus or selection; an image view that asks for alt text; placeholder and
 * active-block decorations; the slash menu and the selection toolbar.
 */
import { EditorState, Plugin, PluginKey, TextSelection, NodeSelection, type Transaction, type Command } from "prosemirror-state";
import { EditorView, Decoration, DecorationSet, type NodeView } from "prosemirror-view";
import { history, undo, redo, closeHistory } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import { baseKeymap, toggleMark, setBlockType, wrapIn, chainCommands, exitCode } from "prosemirror-commands";
import { inputRules, wrappingInputRule, textblockTypeInputRule, InputRule } from "prosemirror-inputrules";
import { splitListItem, liftListItem, sinkListItem } from "prosemirror-schema-list";
import { Fragment, type Node as PMNode, type MarkType } from "prosemirror-model";
import type { Resolvers } from "@survey-studio/render";
import { schema } from "./schema.ts";
import { docToMarkdown, markdownToDoc } from "./convert.ts";
import { slashMenu, slashKey, type SlashItem } from "./slash.ts";
import { BLOCKS, BLOCK_LABELS } from "./blocks.ts";
import { selectionToolbar } from "./toolbar.ts";
import { icon } from "../lib/icons.ts";

// ---------- input rules (Markdown shortcuts) ----------
function markRule(re: RegExp, type: MarkType) {
  return new InputRule(re, (state, match, start, end) => {
    const inner = match[2];
    const from = start + match[1].length;
    const tr = state.tr.replaceWith(from, end, schema.text(inner, [type.create()]));
    return tr.removeStoredMark(type);
  });
}
const rules = inputRules({
  rules: [
    textblockTypeInputRule(/^(#{1,6})\s$/, schema.nodes.heading, (m) => ({ depth: m[1].length })),
    wrappingInputRule(/^\s*>\s$/, schema.nodes.blockquote),
    wrappingInputRule(/^\s*([-+*])\s$/, schema.nodes.bullet_list),
    wrappingInputRule(/^(\d+)\.\s$/, schema.nodes.ordered_list, (m) => ({ start: +m[1] }), (m, n) => n.childCount + n.attrs.start === +m[1]),
    textblockTypeInputRule(/^```([a-z0-9_+-]*)\s$/i, schema.nodes.code_block, (m) => ({ lang: m[1] || null })),
    new InputRule(/^(?:---|\*\*\*)$/, (state, _m, start) => {
      const $s = state.doc.resolve(start);
      if ($s.parent.type !== schema.nodes.paragraph) return null;
      return state.tr.replaceRangeWith($s.before(), $s.after(), schema.nodes.thematic_break.create()).scrollIntoView();
    }),
    markRule(/(^|[^*])\*\*([^*]+)\*\*$/, schema.marks.strong),
    markRule(/(^|[^*_])[*_]([^*_]+)[*_]$/, schema.marks.em),
    markRule(/(^|[^`])`([^`]+)`$/, schema.marks.code),
    markRule(/(^|[^~])~~([^~]+)~~$/, schema.marks.strike),
  ],
});

const listKeys = keymap({
  Enter: splitListItem(schema.nodes.list_item),
  "Mod-[": liftListItem(schema.nodes.list_item),
  "Mod-]": sinkListItem(schema.nodes.list_item),
  Tab: sinkListItem(schema.nodes.list_item),
  "Shift-Tab": liftListItem(schema.nodes.list_item),
});

export const formatKeys: Record<string, Command> = {
  "Mod-z": undo,
  "Shift-Mod-z": redo,
  "Mod-y": redo,
  "Mod-b": toggleMark(schema.marks.strong),
  "Mod-i": toggleMark(schema.marks.em),
  "Mod-e": toggleMark(schema.marks.code),
  "Shift-Mod-x": toggleMark(schema.marks.strike),
  "Shift-Enter": chainCommands(exitCode, (state, dispatch) => {
    dispatch?.(state.tr.replaceSelectionWith(schema.nodes.hard_break.create()).scrollIntoView());
    return true;
  }),
  "Mod-Alt-0": setBlockType(schema.nodes.paragraph),
  "Mod-Alt-2": setBlockType(schema.nodes.heading, { depth: 2 }),
  "Mod-Alt-3": setBlockType(schema.nodes.heading, { depth: 3 }),
  "Mod-Shift-.": wrapIn(schema.nodes.blockquote),
};

// ---------- attribute helpers ----------
type Attr = [string, string | null];
const getAttrs = (n: PMNode): Attr[] => JSON.parse(n.attrs.attributes);
export const getAttr = (n: PMNode, k: string) => getAttrs(n).find(([key]) => key === k)?.[1];
function setAttr(view: EditorView, getPos: () => number | undefined, node: PMNode, k: string, v: string | null | undefined) {
  const attrs = getAttrs(node);
  const i = attrs.findIndex(([key]) => key === k);
  if (v === undefined) {
    if (i >= 0) attrs.splice(i, 1);
  } else if (i >= 0) attrs[i] = [k, v];
  else attrs.push([k, v]);
  const pos = getPos();
  if (pos === undefined) return;
  view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, attributes: JSON.stringify(attrs) }));
}

const LAYOUTS: Record<string, { values: string[]; default: string }> = {
  figure: { values: ["normal", "wide", "full"], default: "normal" },
  gallery: { values: ["normal", "wide", "full"], default: "wide" },
  compare: { values: ["normal", "wide"], default: "wide" },
  chart: { values: ["normal", "wide"], default: "normal" },
};
const LAYOUT_ICON: Record<string, string> = { normal: "image", wide: "wide", full: "wide" };
const KNOWN_CONTAINERS = ["figure", "compare", "gallery", "inset", "pullquote", "fieldnote", "chart"];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** A labelled group of radio-like buttons, keyboard operable with arrows. */
function choice(label: string, values: string[], current: string, onPick: (v: string) => void, opts: { icons?: Record<string, string> } = {}) {
  const g = el("span", "block-bar__choice");
  g.setAttribute("role", "radiogroup");
  g.setAttribute("aria-label", label);
  for (const v of values) {
    const b = el("button", "block-bar__opt");
    b.type = "button";
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(v === current));
    b.tabIndex = v === current ? 0 : -1;
    b.dataset.value = v;
    b.innerHTML = (opts.icons?.[v] ? icon(opts.icons[v], "icon icon--sm") : "") + `<span>${v}</span>`;
    b.addEventListener("mousedown", (e) => e.preventDefault());
    b.addEventListener("click", () => onPick(v));
    g.append(b);
  }
  g.addEventListener("keydown", (e) => {
    const btns = [...g.querySelectorAll<HTMLButtonElement>("button")];
    const i = btns.indexOf(document.activeElement as HTMLButtonElement);
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d || i < 0) return;
    e.preventDefault();
    const t = btns[(i + d + btns.length) % btns.length];
    t.focus();
    t.click();
  });
  return g;
}

/** Container directives: rendered like the published component; controls appear in a bar. */
class ContainerView implements NodeView {
  dom: HTMLElement;
  contentDOM: HTMLElement;
  bar: HTMLElement;
  foot: HTMLElement | null = null;
  constructor(public node: PMNode, public view: EditorView, public getPos: () => number | undefined) {
    const name = node.attrs.name as string;
    const known = KNOWN_CONTAINERS.includes(name);
    this.dom = el("div", `block block--${known ? name : "unknown"}`);
    this.dom.dataset.directive = name;
    this.bar = el("div", "block-bar");
    this.bar.contentEditable = "false";
    this.contentDOM = el("div", "block__content");
    this.dom.append(this.bar, this.contentDOM);
    if (name === "pullquote") {
      this.foot = el("div", "block__foot");
      this.foot.contentEditable = "false";
      this.dom.append(this.foot);
    }
    this.render();
  }

  render() {
    const n = this.node;
    const name = n.attrs.name as string;
    const known = KNOWN_CONTAINERS.includes(name);
    const lab = BLOCK_LABELS[name];
    this.bar.textContent = "";
    const tag = el("span", "block-bar__name");
    tag.innerHTML = icon(lab?.icon ?? "warning", "icon icon--sm") + `<span></span>`;
    tag.querySelector("span")!.textContent = known ? lab.title : `Unsupported block “${name}”`;
    this.bar.append(tag);
    const layout = LAYOUTS[name];
    if (layout) {
      const cur = getAttr(n, "layout") ?? layout.default;
      this.dom.dataset.layout = cur;
      this.bar.append(choice("Layout", layout.values, cur, (v) => this.set("layout", v === layout.default ? undefined : v), { icons: LAYOUT_ICON }));
    }
    if (name === "inset") {
      this.dom.dataset.side = getAttr(n, "side") ?? "left";
      this.bar.append(choice("Image side", ["left", "right"], getAttr(n, "side") ?? "left", (v) => this.set("side", v === "left" ? undefined : v)));
      this.bar.append(choice("Image size", ["third", "half"], getAttr(n, "size") ?? "third", (v) => this.set("size", v === "third" ? undefined : v)));
    }
    if (name === "fieldnote") {
      const kind = getAttr(n, "kind") ?? "note";
      this.dom.dataset.kind = kind;
      this.bar.append(choice("Kind", ["note", "update", "correction", "aside"], kind, (v) => this.set("kind", v === "note" ? undefined : v)));
      const label = el("span", "block__label mono-label");
      const names: Record<string, string> = { note: "Field note", update: "Update", correction: "Correction", aside: "Aside" };
      label.textContent = (n.attrs.label as string | null) ?? names[kind] ?? "Field note";
      const date = getAttr(n, "date");
      if (date) label.textContent += ` · ${date}`;
      this.dom.querySelector(".block__label")?.remove();
      this.dom.insertBefore(label, this.contentDOM);
      label.contentEditable = "false";
    }
    if (name === "pullquote" && this.foot) {
      this.foot.textContent = "";
      const cite = el("input", "block__cite");
      cite.placeholder = "Attribution (optional)";
      cite.value = getAttr(n, "cite") ?? "";
      cite.setAttribute("aria-label", "Pull quote attribution");
      cite.addEventListener("change", () => this.set("cite", cite.value.trim() || undefined));
      cite.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          cite.blur();
          this.view.focus();
        }
      });
      const dash = el("span", "block__dash", "—");
      dash.setAttribute("aria-hidden", "true");
      const ex = el("label", "block__flag");
      const box = el("input");
      box.type = "checkbox";
      box.checked = getAttr(n, "excerpt") !== undefined;
      box.addEventListener("change", () => this.set("excerpt", box.checked ? null : undefined));
      ex.append(box, document.createTextNode("Repeats text from the article"));
      ex.title = "Marks the quote as an excerpt, hidden from screen readers so it is not read twice.";
      this.foot.append(dash, cite, ex);
    }
    if (!known) {
      const raw = el("code", "block__raw");
      raw.textContent = `:::${name}${n.attrs.label !== null ? `[${n.attrs.label}]` : ""}${getAttrs(n).length ? " {…}" : ""}`;
      const note = el("span", "block-bar__note", "Preserved exactly. Publishing is blocked until it is removed or supported.");
      this.bar.append(raw, note);
    }
  }

  set(k: string, v: string | null | undefined) {
    setAttr(this.view, this.getPos, this.node, k, v);
  }

  update(node: PMNode) {
    if (node.type !== this.node.type || node.attrs.name !== this.node.attrs.name) return false;
    const changed = node.attrs.attributes !== this.node.attrs.attributes || node.attrs.label !== this.node.attrs.label;
    this.node = node;
    if (changed) this.render();
    return true;
  }
  stopEvent(e: Event) {
    const t = e.target as Node;
    return this.bar.contains(t) || !!this.foot?.contains(t) || !!(t as Element).closest?.(".block__label");
  }
  ignoreMutation(m: MutationRecord | { type: "selection"; target: Node }) {
    const t = m.target as Node;
    return this.bar.contains(t) || !!this.foot?.contains(t) || this.bar === t || this.foot === t || !!(t as Element).classList?.contains("block__label") || m.target === this.dom && m.type === "attributes";
  }
}

export interface Catalog {
  terrain: { id: string; title: string }[];
  projects: { id: string; title: string }[];
  articles: { id: string; title: string }[];
}

/** Leaf directives (terrain, project, article, unknown): a WYSIWYG card with a picker. */
class LeafView implements NodeView {
  dom: HTMLElement;
  constructor(public node: PMNode, public view: EditorView, public getPos: () => number | undefined, private ctx: EditorContext) {
    this.dom = el("div");
    this.dom.contentEditable = "false";
    this.render();
  }
  render() {
    const n = this.node;
    const name = n.attrs.name as string;
    const known = ["terrain", "project", "article"].includes(name);
    this.dom.className = `block block--leaf block--${known ? name : "unknown"}`;
    this.dom.dataset.directive = name;
    this.dom.textContent = "";
    const bar = el("div", "block-bar");
    const lab = BLOCK_LABELS[name];
    const tag = el("span", "block-bar__name");
    tag.innerHTML = icon(lab?.icon ?? "warning", "icon icon--sm") + "<span></span>";
    tag.querySelector("span")!.textContent = known ? lab.title : `Unsupported block “${name}”`;
    bar.append(tag);
    this.dom.append(bar);
    const r = this.ctx.resolvers ?? {};
    if (name === "terrain") {
      const study = getAttr(n, "study") ?? "";
      bar.append(this.picker("Study", "study", study, this.ctx.catalog?.terrain ?? []));
      const t = r.terrain?.(study);
      const fig = el("figure", "block__terrain");
      if (t) {
        const img = el("img");
        img.src = t.src;
        img.alt = t.alt;
        fig.append(img);
      } else fig.append(el("div", "img-slot", `Unknown study “${study}”`));
      const cap = el("figcaption", undefined, (n.attrs.label as string | null) ?? t?.title ?? "");
      fig.append(cap);
      this.dom.append(fig);
    } else if (name === "project" || name === "article") {
      const key = name === "project" ? "id" : "slug";
      const id = getAttr(n, key) ?? "";
      bar.append(this.picker(name === "project" ? "Project" : "Note", key, id, (name === "project" ? this.ctx.catalog?.projects : this.ctx.catalog?.articles) ?? []));
      const ref = name === "project" ? r.project?.(id) : r.article?.(id);
      const card = el("div", "block__ref");
      card.append(el("span", "block__ref-kind mono-label", name === "project" ? "Project" : "Note"));
      card.append(el("span", "block__ref-title", (n.attrs.label as string | null) ?? ref?.title ?? `Unknown ${name} “${id}”`));
      if (ref?.description) card.append(el("span", "block__ref-desc", ref.description));
      this.dom.append(card);
    } else {
      const raw = el("code", "block__raw");
      raw.textContent = `::${name}${n.attrs.label !== null ? `[${n.attrs.label}]` : ""}{${getAttrs(n).map(([k, v]) => (v === null ? k : `${k}=${v}`)).join(" ")}}`;
      bar.append(el("span", "block-bar__note", "Preserved exactly. Publishing is blocked until it is removed or supported."));
      this.dom.append(raw);
    }
  }
  picker(label: string, key: string, value: string, options: { id: string; title: string }[]) {
    const s = el("select", "block-bar__select");
    s.setAttribute("aria-label", label);
    const all = options.some((o) => o.id === value) ? options : [{ id: value, title: `${value} (unknown)` }, ...options];
    for (const o of all) {
      const opt = el("option", undefined, o.title);
      opt.value = o.id;
      opt.selected = o.id === value;
      s.append(opt);
    }
    s.addEventListener("change", () => setAttr(this.view, this.getPos, this.node, key, s.value));
    return s;
  }
  update(node: PMNode) {
    if (node.type !== this.node.type) return false;
    const same = node.attrs.name === this.node.attrs.name && node.attrs.attributes === this.node.attrs.attributes && node.attrs.label === this.node.attrs.label;
    this.node = node;
    if (!same) this.render();
    return true;
  }
  selectNode() {
    this.dom.classList.add("is-selected");
  }
  deselectNode() {
    this.dom.classList.remove("is-selected");
  }
  stopEvent(e: Event) {
    return !!(e.target as Element).closest?.("select, input, button");
  }
  ignoreMutation() {
    return true;
  }
}

/** Inline image: shows the picture (or an empty slot) and asks for alt text when it is missing. */
class ImageView implements NodeView {
  dom: HTMLElement;
  private pop: HTMLElement | null = null;
  constructor(public node: PMNode, public view: EditorView, public getPos: () => number | undefined, private ctx: EditorContext = {}) {
    this.dom = el("span", "img");
    this.render();
  }
  render() {
    const { url, alt, title } = this.node.attrs as { url: string; alt: string; title: string | null };
    this.dom.textContent = "";
    this.dom.classList.toggle("img--no-alt", !alt.trim());
    if (url) {
      const img = el("img");
      img.src = this.ctx.media ? this.ctx.media.src(url) : url;
      img.alt = alt;
      img.draggable = false;
      img.addEventListener("error", () => img.replaceWith(this.slot(`Image not found: ${url}`)), { once: true });
      this.dom.append(img);
    } else this.dom.append(this.slot("No image yet"));
    if (title) {
      const t = el("span", "img__label mono-label", title);
      this.dom.append(t);
    }
    const btn = el("button", "img__alt");
    btn.type = "button";
    btn.contentEditable = "false";
    btn.innerHTML = alt.trim() ? `${icon("alt", "icon icon--sm")}<span>Alt</span>` : `${icon("warning", "icon icon--sm")}<span>Add alt text</span>`;
    btn.setAttribute("aria-label", alt.trim() ? `Edit alt text: ${alt}` : "Add alt text (missing)");
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("click", () => this.openAlt());
    this.dom.append(btn);
  }
  slot(text: string) {
    const media = this.ctx.media;
    const s = el(media ? "button" : "span", "img-slot") as HTMLElement;
    s.innerHTML = `${icon("image")}<span></span><span class="img-slot__hint">${media ? "Choose from the library, or drop an image here" : "Drop an image here"}</span>`;
    s.querySelector("span")!.textContent = text;
    if (media) {
      (s as HTMLButtonElement).type = "button";
      s.contentEditable = "false";
      s.addEventListener("mousedown", (e) => e.preventDefault());
      s.addEventListener("click", async () => {
        const r = await media.pick();
        if (r) this.fill(r);
      });
    }
    return s;
  }
  /** Put a library image into this slot (and ask for alt text if it has none). */
  fill(r: InsertedImage) {
    const pos = this.getPos();
    if (pos === undefined) return;
    this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, { ...this.node.attrs, url: r.url, alt: r.alt || this.node.attrs.alt }));
    if (!(r.alt || this.node.attrs.alt)) requestAnimationFrame(() => this.openAlt());
  }
  openAlt() {
    if (this.pop) return;
    const pop = el("span", "img__pop float");
    pop.contentEditable = "false";
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "Alt text");
    const lab = el("label", "field");
    const id = `alt-${Math.random().toString(36).slice(2, 8)}`;
    lab.htmlFor = id;
    lab.innerHTML = `<span class="field__label">Alt text</span>`;
    const ta = el("textarea", "textarea");
    ta.id = id;
    ta.rows = 3;
    ta.value = this.node.attrs.alt;
    ta.placeholder = "Describe what the image shows for someone who cannot see it.";
    const actions = el("span", "img__pop-actions");
    const done = el("button", "btn btn--primary btn--sm", "Done");
    done.type = "button";
    const cancel = el("button", "btn btn--quiet btn--sm", "Cancel");
    cancel.type = "button";
    actions.append(cancel, done);
    pop.append(lab, ta, actions);
    const commit = () => {
      const pos = this.getPos();
      if (pos !== undefined && ta.value !== this.node.attrs.alt) this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, { ...this.node.attrs, alt: ta.value.trim() }));
      this.closeAlt();
    };
    done.addEventListener("click", commit);
    cancel.addEventListener("click", () => this.closeAlt());
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.closeAlt();
      }
    });
    this.dom.append(pop);
    this.pop = pop;
    ta.focus();
  }
  closeAlt() {
    this.pop?.remove();
    this.pop = null;
    this.view.focus();
  }
  update(node: PMNode) {
    if (node.type !== this.node.type) return false;
    const changed = node.attrs.url !== this.node.attrs.url || node.attrs.alt !== this.node.attrs.alt || node.attrs.title !== this.node.attrs.title;
    this.node = node;
    if (changed && !this.pop) this.render();
    return true;
  }
  selectNode() {
    this.dom.classList.add("is-selected");
  }
  deselectNode() {
    this.dom.classList.remove("is-selected");
  }
  stopEvent(e: Event) {
    return !!(e.target as Element).closest?.(".img__pop, .img__alt, button.img-slot");
  }
  ignoreMutation() {
    return true;
  }
}

// ---------- decorations: active block, placeholders ----------
const activeKey = new PluginKey("active-block");
/** Marks the top-level block holding the selection (`is-active`): drives block bars on touch and focus-mode dimming. */
const activeBlock = new Plugin({
  key: activeKey,
  props: {
    decorations(state) {
      const $f = state.selection.$from;
      if ($f.depth === 0 && !(state.selection instanceof NodeSelection)) return null;
      const pos = state.selection instanceof NodeSelection && $f.depth === 0 ? state.selection.from : $f.before(1);
      const node = state.doc.nodeAt(pos);
      if (!node) return null;
      return DecorationSet.create(state.doc, [Decoration.node(pos, pos + node.nodeSize, { class: "is-active" })]);
    },
  },
});

function placeholders(text: { empty: string; line: string }) {
  return new Plugin({
    props: {
      decorations(state) {
        const decos: Decoration[] = [];
        const doc = state.doc;
        const only = doc.childCount === 1 && doc.firstChild!.isTextblock && doc.firstChild!.content.size === 0;
        if (only) decos.push(Decoration.node(0, doc.firstChild!.nodeSize, { class: "is-empty", "data-placeholder": text.empty }));
        else {
          const $f = state.selection.$from;
          const p = $f.parent;
          if (state.selection.empty && p.type === schema.nodes.paragraph && p.content.size === 0 && $f.depth >= 1) {
            const inBlock = $f.depth > 1;
            decos.push(Decoration.node($f.before(), $f.after(), { class: "is-empty", "data-placeholder": inBlock ? "Write here" : text.line }));
          }
        }
        return DecorationSet.create(doc, decos);
      },
    },
  });
}

// ---------- inserting blocks ----------
export function insertBlock(view: EditorView, item: SlashItem, from: number) {
  const $from = view.state.doc.resolve(from);
  const start = $from.before();
  const end = $from.after();
  // Text shortcuts: replace the "/query" with the Markdown prefix so input rules apply.
  if (/^(#{1,6} |- |> )$/.test(item.markdown)) {
    let tr = view.state.tr.delete(from, view.state.selection.from);
    tr = tr.insertText(item.markdown.trimEnd(), from);
    view.dispatch(tr);
    view.dispatch(view.state.tr.insertText(" "));
    view.focus();
    return;
  }
  // New blocks carry no remembered source: they are serialized canonically.
  const blocks: PMNode[] = [];
  markdownToDoc(item.markdown).forEach((b) => blocks.push(b.type.create({ ...b.attrs, src: null }, b.content, b.marks)));
  if (blocks[blocks.length - 1]?.type !== schema.nodes.paragraph) blocks.push(schema.nodes.paragraph.create());
  let tr = view.state.tr.replaceWith(start, end, Fragment.from(blocks));
  // Put the cursor in the first editable text inside the new block.
  let target = start + 1;
  tr.doc.nodesBetween(start, start + blocks[0].nodeSize, (n, pos) => {
    if (target !== start + 1) return false;
    if (n.isTextblock && (n.type !== schema.nodes.paragraph || !n.firstChild || n.firstChild.type.name !== "image")) {
      target = pos + 1 + (n.type === schema.nodes.paragraph ? n.content.size : 0);
      return false;
    }
    return true;
  });
  tr = tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(target, tr.doc.content.size)))).scrollIntoView();
  view.dispatch(tr);
  view.focus();
}

/** Open the block menu from a control (the + button): types "/" into an empty paragraph. */
export function openBlockMenu(view: EditorView) {
  const { state } = view;
  const $f = state.selection.$from;
  let tr = state.tr;
  if (!($f.parent.type === schema.nodes.paragraph && $f.parent.content.size === 0)) {
    const after = $f.depth >= 1 ? $f.after(1) : state.doc.content.size;
    tr = tr.insert(after, schema.nodes.paragraph.create());
    tr = tr.setSelection(TextSelection.create(tr.doc, after + 1));
  }
  tr = tr.insertText("/");
  view.dispatch(tr.scrollIntoView());
  view.focus();
}

// ---------- the editor ----------
export interface InsertedImage {
  url: string;
  alt: string;
  caption?: string;
}

/** The media library, as the editor sees it (views/media.ts mediaHooks). */
export interface MediaHooks {
  /** Where the browser loads a Markdown image URL from. */
  src(url: string): string;
  /** Choose a library image (or upload one). */
  pick(): Promise<InsertedImage | null>;
  /** Upload a dropped or pasted file, asking for alt text. */
  upload(file: File): Promise<InsertedImage | null>;
  accepts(file: File): boolean;
}

export interface EditorContext {
  resolvers?: Resolvers;
  catalog?: Catalog;
  media?: MediaHooks;
}

const IMAGE_BLOCKS = new Set(["figure", "gallery", "compare", "inset"]);

/**
 * Put uploaded images where they were dropped or pasted: into the first empty image slot of the
 * figure, gallery, comparison or inset under the drop point; appended to a gallery; otherwise as a
 * new figure after the current block.
 */
export async function insertImages(view: EditorView, files: File[], media: MediaHooks, at?: number) {
  for (const file of files) {
    const r = await media.upload(file);
    if (!r || !r.url) continue;
    const { state } = view;
    const pos = Math.min(at ?? state.selection.from, state.doc.content.size);
    const $p = state.doc.resolve(pos);
    let container: { node: PMNode; pos: number } | null = null;
    for (let d = $p.depth; d >= 1; d--) {
      const n = $p.node(d);
      if (n.type === schema.nodes.container_directive && IMAGE_BLOCKS.has(n.attrs.name)) {
        container = { node: n, pos: $p.before(d) };
        break;
      }
    }
    if (!container && state.selection instanceof NodeSelection && state.selection.node.type === schema.nodes.container_directive && IMAGE_BLOCKS.has(state.selection.node.attrs.name)) container = { node: state.selection.node, pos: state.selection.from };
    const image = schema.nodes.image.create({ url: r.url, alt: r.alt, title: null });
    let tr = state.tr;
    let done = false;
    if (container) {
      let empty = -1;
      let lastPara = -1;
      container.node.descendants((n, p) => {
        if (empty >= 0) return false;
        if (n.type === schema.nodes.image && !n.attrs.url) empty = container!.pos + 1 + p;
        if (n.type === schema.nodes.paragraph && n.firstChild?.type === schema.nodes.image && lastPara < 0) lastPara = container!.pos + 1 + p;
        return true;
      });
      if (empty >= 0) {
        const old = tr.doc.nodeAt(empty)!;
        tr = tr.setNodeMarkup(empty, undefined, { ...old.attrs, url: r.url, alt: r.alt || old.attrs.alt });
        done = true;
      } else if (lastPara >= 0 && container.node.attrs.name === "gallery") {
        const para = tr.doc.nodeAt(lastPara)!;
        tr = tr.insert(lastPara + para.nodeSize - 1, [schema.text("\n"), image]);
        done = true;
      }
    }
    if (!done) {
      const block = markdownToDoc(`:::figure\n![](<>)\n\n${r.caption || "Caption."}\n:::`).firstChild!;
      const fig = block.copy(block.content.replaceChild(0, block.content.child(0).copy(Fragment.from(image))));
      const after = $p.depth >= 1 ? $p.after(1) : pos;
      tr = tr.insert(after, fig);
    }
    view.dispatch(tr.scrollIntoView());
  }
  view.focus();
}

function imageFiles(list: FileList | null | undefined, media: MediaHooks): File[] {
  return [...(list ?? [])].filter((f) => media.accepts(f));
}

export interface RichEditorOptions extends EditorContext {
  onChange?: () => void;
  debounce?: number;
  onSerialized?: (markdown: string, ms: number) => void;
  /** Host element for floating UI (slash menu, toolbar). */
  overlayHost?: () => HTMLElement;
  label?: string;
}

export class RichEditor {
  view: EditorView;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dirty = false;

  constructor(public mount: HTMLElement, body: string, public opts: RichEditorOptions = {}) {
    this.view = new EditorView(mount, {
      state: this.createState(body),
      nodeViews: {
        container_directive: (n, v, g) => new ContainerView(n, v, g),
        leaf_directive: (n, v, g) => new LeafView(n, v, g, opts),
        image: (n, v, g) => new ImageView(n, v, g, opts),
      },
      handlePaste: (view, e) => {
        const media = opts.media;
        const files = media ? imageFiles(e.clipboardData?.files, media) : [];
        if (!media || !files.length) return false;
        e.preventDefault();
        void insertImages(view, files, media);
        return true;
      },
      handleDrop: (view, e) => {
        const media = opts.media;
        const files = media ? imageFiles((e as DragEvent).dataTransfer?.files, media) : [];
        if (!media || !files.length) return false;
        e.preventDefault();
        const at = view.posAtCoords({ left: (e as DragEvent).clientX, top: (e as DragEvent).clientY })?.pos;
        void insertImages(view, files, media, at);
        return true;
      },
      dispatchTransaction: (tr: Transaction) => {
        const s = this.view.state.apply(tr);
        this.view.updateState(s);
        if (tr.docChanged) this.scheduleSerialize();
      },
      attributes: { class: "writing pm", spellcheck: "true", "aria-label": opts.label ?? "Document body", role: "textbox", "aria-multiline": "true", autocapitalize: "sentences" },
    });
  }

  createState(body: string) {
    return EditorState.create({
      doc: markdownToDoc(body),
      plugins: [
        slashMenu({ items: BLOCKS, insert: insertBlock, host: this.opts.overlayHost }),
        selectionToolbar({ host: this.opts.overlayHost, onInsert: openBlockMenu }),
        rules,
        listKeys,
        keymap(formatKeys),
        keymap(baseKeymap),
        history(),
        activeBlock,
        placeholders({ empty: "Start writing, or type / to insert a block.", line: "Type / for blocks" }),
      ],
    });
  }

  scheduleSerialize() {
    this.dirty = true;
    this.opts.onChange?.();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o: object) => number }).requestIdleCallback;
      if (ric && this.opts.debounce !== 0) ric(() => this.dirty && this.flush(), { timeout: 1000 });
      else this.flush();
    }, this.opts.debounce ?? 400);
  }

  flush(): string {
    clearTimeout(this.timer);
    const t0 = performance.now();
    const md = docToMarkdown(this.view.state.doc);
    this.dirty = false;
    this.opts.onSerialized?.(md, performance.now() - t0);
    return md;
  }

  get isDirty() {
    return this.dirty;
  }

  /** Apply Markdown edited in source mode as one history step, replacing only changed blocks. */
  applyMarkdown(body: string) {
    const next = markdownToDoc(body);
    const cur = this.view.state.doc;
    const start = cur.content.findDiffStart(next.content);
    if (start === null && cur.attrs.lead === next.attrs.lead) return;
    let tr = closeHistory(this.view.state.tr);
    if (start !== null) {
      let { a: endA, b: endB } = cur.content.findDiffEnd(next.content)!;
      const overlap = start - Math.min(endA, endB);
      if (overlap > 0) {
        endA += overlap;
        endB += overlap;
      }
      tr = tr.replace(start, endA, next.slice(start, endB));
    }
    if (cur.attrs.lead !== next.attrs.lead) tr = tr.setDocAttribute("lead", next.attrs.lead);
    this.view.dispatch(closeHistory(tr));
  }

  closeHistory() {
    this.view.dispatch(closeHistory(this.view.state.tr));
  }
  undo() {
    return undo(this.view.state, this.view.dispatch);
  }
  redo() {
    return redo(this.view.state, this.view.dispatch);
  }
  focus() {
    this.view.focus();
  }
  run(cmd: Command) {
    return cmd(this.view.state, this.view.dispatch, this.view);
  }
  openBlockMenu() {
    openBlockMenu(this.view);
  }
  get slashOpen() {
    return !!slashKey.getState(this.view.state)?.active;
  }
  /** Move the caret to the start of the body (used by the title's Enter key). */
  focusStart() {
    const tr = this.view.state.tr.setSelection(TextSelection.atStart(this.view.state.doc));
    this.view.dispatch(tr.scrollIntoView());
    this.view.focus();
  }
  destroy() {
    clearTimeout(this.timer);
    this.view.destroy();
  }
}
