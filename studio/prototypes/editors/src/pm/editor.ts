/**
 * Direct-ProseMirror rich editor: ProseMirror core packages + our converter. No framework.
 */
import { EditorState, Plugin, PluginKey, TextSelection, type Transaction, type Command } from "prosemirror-state";
import { EditorView, type NodeView } from "prosemirror-view";
import { history, undo, redo, closeHistory } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import { baseKeymap, toggleMark, setBlockType, wrapIn, chainCommands, exitCode } from "prosemirror-commands";
import { inputRules, wrappingInputRule, textblockTypeInputRule, InputRule } from "prosemirror-inputrules";
import { splitListItem, liftListItem, sinkListItem } from "prosemirror-schema-list";
import { Fragment, type Node as PMNode, type MarkType } from "prosemirror-model";
import { schema } from "./schema.ts";
import { docToMarkdown, markdownToDoc } from "./convert.ts";
import { slashMenu, type SlashItem } from "../shared/slash.ts";

// ---------- input rules ----------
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
    new InputRule(/^(?:---|\*\*\*)$/, (state, _m, start, end) => {
      const $s = state.doc.resolve(start);
      if ($s.parent.type !== schema.nodes.paragraph) return null;
      return state.tr.replaceRangeWith($s.before(), $s.after(), schema.nodes.thematic_break.create()).scrollIntoView();
    }),
    markRule(/(^|[^*])\*\*([^*]+)\*\*$/, schema.marks.strong),
    markRule(/(^|[^*_])[*_]([^*_]+)[*_]$/, schema.marks.em),
    markRule(/(^|[^`])`([^`]+)`$/, schema.marks.code),
  ],
});

const listKeys = keymap({
  Enter: splitListItem(schema.nodes.list_item),
  "Mod-[": liftListItem(schema.nodes.list_item),
  "Mod-]": sinkListItem(schema.nodes.list_item),
  Tab: sinkListItem(schema.nodes.list_item),
  "Shift-Tab": liftListItem(schema.nodes.list_item),
});

const markKeys = keymap({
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
  "Shift-Mod-0": setBlockType(schema.nodes.paragraph),
  "Shift-Mod-1": setBlockType(schema.nodes.heading, { depth: 1 }),
  "Shift-Mod-2": setBlockType(schema.nodes.heading, { depth: 2 }),
  "Shift-Mod-3": setBlockType(schema.nodes.heading, { depth: 3 }),
  "Mod->": wrapIn(schema.nodes.blockquote),
});

// ---------- node views ----------
type Attr = [string, string | null];
const getAttrs = (n: PMNode): Attr[] => JSON.parse(n.attrs.attributes);
const getAttr = (n: PMNode, k: string) => getAttrs(n).find(([key]) => key === k)?.[1];
function setAttr(view: EditorView, getPos: () => number | undefined, node: PMNode, k: string, v: string | null | undefined) {
  const attrs = getAttrs(node).filter(([key]) => key !== k);
  if (v !== undefined) attrs.push([k, v]);
  const pos = getPos();
  if (pos === undefined) return;
  view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, attributes: JSON.stringify(attrs) }));
}

const LAYOUTS: Record<string, string[]> = { figure: ["normal", "wide", "full"], gallery: ["normal", "wide", "full"], compare: ["normal", "wide"], chart: ["normal", "wide"] };

/** Container directives: a labelled frame with contextual controls, children edited in place. */
class ContainerView implements NodeView {
  dom: HTMLElement;
  contentDOM: HTMLElement;
  bar: HTMLElement;
  constructor(public node: PMNode, public view: EditorView, public getPos: () => number | undefined) {
    const name = node.attrs.name as string;
    this.dom = document.createElement("div");
    this.dom.className = `pm-directive pm-directive--${name}`;
    this.dom.dataset.directive = name;
    this.bar = document.createElement("div");
    this.bar.className = "pm-directive__bar";
    this.bar.contentEditable = "false";
    this.contentDOM = document.createElement("div");
    this.contentDOM.className = "pm-directive__content";
    this.dom.append(this.bar, this.contentDOM);
    this.renderBar();
  }
  renderBar() {
    const n = this.node;
    const name = n.attrs.name as string;
    this.bar.textContent = "";
    const known = ["figure", "compare", "gallery", "inset", "pullquote", "fieldnote", "chart"].includes(name);
    const tag = document.createElement("span");
    tag.className = "pm-directive__name";
    tag.textContent = known ? name : `${name} (unsupported, preserved)`;
    this.bar.append(tag);
    const layouts = LAYOUTS[name];
    if (layouts) {
      const group = document.createElement("span");
      group.setAttribute("role", "radiogroup");
      group.setAttribute("aria-label", "Layout");
      const current = getAttr(n, "layout") ?? (name === "figure" ? "normal" : "wide");
      for (const l of layouts) {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = l;
        b.setAttribute("role", "radio");
        b.setAttribute("aria-checked", String(l === current));
        b.dataset.layout = l;
        b.addEventListener("mousedown", (e) => e.preventDefault());
        b.addEventListener("click", () => setAttr(this.view, this.getPos, this.node, "layout", l === "normal" && name === "figure" ? undefined : l));
        group.append(b);
      }
      this.bar.append(group);
    }
    if (name === "pullquote") {
      const cite = document.createElement("input");
      cite.placeholder = "Attribution";
      cite.value = getAttr(n, "cite") ?? "";
      cite.setAttribute("aria-label", "Pull quote attribution");
      cite.addEventListener("change", () => setAttr(this.view, this.getPos, this.node, "cite", cite.value || undefined));
      this.bar.append(cite);
    }
    if (!known) this.dom.classList.add("pm-directive--unknown");
  }
  update(node: PMNode) {
    if (node.type !== this.node.type || node.attrs.name !== this.node.attrs.name) return false;
    const changed = node.attrs.attributes !== this.node.attrs.attributes;
    this.node = node;
    if (changed) this.renderBar();
    return true;
  }
  stopEvent(e: Event) {
    return this.bar.contains(e.target as Node);
  }
  ignoreMutation(m: MutationRecord | { type: "selection"; target: Node }) {
    return this.bar.contains(m.target as Node);
  }
}

/** Leaf directives (terrain, project, article, unknown): a card with an attribute form. */
class LeafView implements NodeView {
  dom: HTMLElement;
  constructor(public node: PMNode, public view: EditorView, public getPos: () => number | undefined) {
    this.dom = document.createElement("div");
    this.render();
  }
  render() {
    const n = this.node;
    const name = n.attrs.name as string;
    this.dom.className = `pm-leaf pm-leaf--${name}`;
    this.dom.contentEditable = "false";
    this.dom.textContent = "";
    const title = document.createElement("div");
    title.className = "pm-leaf__title";
    const known = ["terrain", "project", "article"].includes(name);
    title.textContent = known ? { terrain: "Terrain study", project: "Project reference", article: "Article reference" }[name]! : `::${name} (unsupported, preserved)`;
    this.dom.append(title);
    const key = { terrain: "study", project: "id", article: "slug" }[name];
    if (key) {
      const input = document.createElement("input");
      input.value = getAttr(n, key) ?? "";
      input.setAttribute("aria-label", key);
      input.addEventListener("change", () => setAttr(this.view, this.getPos, this.node, key, input.value));
      this.dom.append(input);
    } else {
      const raw = document.createElement("code");
      raw.textContent = JSON.stringify(getAttrs(n));
      this.dom.append(raw);
    }
    if (name === "terrain") {
      const img = document.createElement("img");
      img.src = `/terrain/${getAttr(n, "study")}/static.svg`;
      img.alt = "";
      this.dom.append(img);
    }
  }
  update(node: PMNode) {
    if (node.type !== this.node.type) return false;
    const same = node.attrs.name === this.node.attrs.name && node.attrs.attributes === this.node.attrs.attributes;
    this.node = node;
    if (!same) this.render();
    return true;
  }
  stopEvent() {
    return true;
  }
  ignoreMutation() {
    return true;
  }
}

// ---------- slash menu items: templates are Markdown, parsed with our own converter ----------
export const SLASH_ITEMS: SlashItem[] = [
  { id: "h2", title: "Heading", description: "Section heading", markdown: "## " },
  { id: "figure", title: "Image with caption", description: "One image, caption, layout", markdown: ":::figure\n![Describe the image](/media/placeholder.jpg)\n\nCaption.\n:::" },
  { id: "figure-wide", title: "Wide image", description: "Breaks out of the text column", markdown: ":::figure{layout=wide}\n![Describe the image](/media/placeholder.jpg)\n\nCaption.\n:::" },
  { id: "compare", title: "Comparison", description: "Two images side by side", markdown: ':::compare\n![Before](/media/a.jpg "Before")\n![After](/media/b.jpg "After")\n\nCaption.\n:::' },
  { id: "gallery", title: "Gallery", description: "A grid of photographs", markdown: ":::gallery\n![One](/media/1.jpg)\n![Two](/media/2.jpg)\n![Three](/media/3.jpg)\n:::" },
  { id: "inset", title: "Image and prose", description: "Image beside a passage", markdown: ":::inset{side=left}\n![Describe the image](/media/placeholder.jpg)\n\nProse beside the image.\n:::" },
  { id: "pullquote", title: "Pull quote", description: "A display quotation", markdown: ":::pullquote\nThe quotation.\n:::" },
  { id: "fieldnote", title: "Field note", description: "A marginal annotation", markdown: ":::fieldnote\nThe note.\n:::" },
  { id: "code", title: "Code", description: "Code block with filename", markdown: '```ts title="file.ts"\n\n```' },
  { id: "math", title: "Equation", description: "Display mathematics", markdown: "$$\nE = mc^2\n$$" },
  { id: "chart", title: "Chart", description: "Chart from a table", markdown: ":::chart[Title]{type=column}\n| label | value |\n| --- | --- |\n| A | 1 |\n| B | 2 |\n:::" },
  { id: "terrain", title: "Terrain study", description: "Embed a contour study", markdown: "::terrain{study=mount-desert-island-01}" },
  { id: "project", title: "Project reference", description: "Card linking a project", markdown: "::project{id=rep-rat}" },
  { id: "article", title: "Article reference", description: "Card linking a note", markdown: "::article{slug=make-retries-safe}" },
  { id: "hr", title: "Divider", description: "Horizontal rule", markdown: "---" },
];

export function insertMarkdownBlock(view: EditorView, markdown: string, replaceFrom: number, replaceTo: number) {
  // New blocks carry no remembered source: they are serialized canonically.
  const blocks: PMNode[] = [];
  markdownToDoc(markdown).forEach((b) => blocks.push(b.type.create({ ...b.attrs, src: null }, b.content, b.marks)));
  const frag = Fragment.from(blocks);
  const $from = view.state.doc.resolve(replaceFrom);
  // replace the whole (empty) paragraph that held the slash command
  const start = $from.before();
  const end = $from.after();
  let tr = view.state.tr.replaceWith(start, end, frag);
  void replaceTo;
  const sel = TextSelection.near(tr.doc.resolve(Math.min(start + 2, tr.doc.content.size)));
  tr = tr.setSelection(sel).scrollIntoView();
  view.dispatch(tr);
  view.focus();
}

// ---------- the editor ----------
export interface RichEditorOptions {
  onChange?: () => void;
  /** Debounce (ms) before serializing after typing. */
  debounce?: number;
  /** Benchmark switch: no custom node views. */
  plain?: boolean;
  onSerialized?: (markdown: string, ms: number) => void;
}

export class PMRichEditor {
  view: EditorView;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dirty = false;
  lastSerializeMs = 0;
  /** Time spent applying + rendering each transaction (for the perf harness). */
  dispatchMs: number[] = [];

  constructor(public mount: HTMLElement, body: string, public opts: RichEditorOptions = {}) {
    const state = this.createState(body);
    this.view = new EditorView(mount, {
      state,
      nodeViews: opts.plain
        ? {}
        : {
            container_directive: (n, v, g) => new ContainerView(n, v, g),
            leaf_directive: (n, v, g) => new LeafView(n, v, g),
          },
      dispatchTransaction: (tr: Transaction) => {
        const t0 = performance.now();
        const s = this.view.state.apply(tr);
        this.view.updateState(s);
        this.dispatchMs.push(performance.now() - t0);
        if (tr.docChanged) this.scheduleSerialize();
      },
      attributes: { class: "prose pm-rich", spellcheck: "true", "aria-label": "Document", role: "textbox", "aria-multiline": "true" },
    });
  }

  createState(body: string) {
    return EditorState.create({
      doc: markdownToDoc(body),
      plugins: [
        // first, so it sees Enter/Arrow keys before the keymaps do
        slashMenu({ items: SLASH_ITEMS, insert: insertMarkdownBlock }),
        rules,
        listKeys,
        markKeys,
        keymap(baseKeymap),
        history(),
      ],
    });
  }

  scheduleSerialize() {
    this.dirty = true;
    this.opts.onChange?.();
    clearTimeout(this.timer);
    // Serialize after a pause in typing, in idle time where available, so it never delays a keystroke.
    this.timer = setTimeout(() => {
      const ric = (globalThis as any).requestIdleCallback as undefined | ((cb: () => void, o: object) => number);
      if (ric && this.opts.debounce !== 0) ric(() => this.dirty && this.flush(), { timeout: 1000 });
      else this.flush();
    }, this.opts.debounce ?? 400);
  }

  /** Serialize now (used on mode switch, save, unload). */
  flush(): string {
    clearTimeout(this.timer);
    const t0 = performance.now();
    const md = docToMarkdown(this.view.state.doc);
    this.lastSerializeMs = performance.now() - t0;
    this.dirty = false;
    this.opts.onSerialized?.(md, this.lastSerializeMs);
    return md;
  }

  get isDirty() {
    return this.dirty;
  }

  /**
   * Apply Markdown edited in source mode as ONE transaction on the existing state, so the rich
   * history survives a mode switch and Mod-z in rich mode steps back through the source edit.
   * Only the changed range of top-level blocks is replaced.
   */
  applyMarkdown(body: string) {
    const next = markdownToDoc(body);
    const cur = this.view.state.doc;
    let start = cur.content.findDiffStart(next.content);
    if (start === null && cur.attrs.lead === next.attrs.lead) return;
    // A source-mode session is its own undo step, never merged with neighbouring rich edits.
    let tr = closeHistory(this.view.state.tr);
    if (start !== null) {
      const end = cur.content.findDiffEnd(next.content)!;
      let { a: endA, b: endB } = end;
      const overlap = start - Math.min(endA, endB);
      if (overlap > 0) {
        endA += overlap;
        endB += overlap;
      }
      tr = tr.replace(start, endA, next.slice(start, endB));
    }
    if (cur.attrs.lead !== next.attrs.lead) tr = tr.setDocAttribute("lead", next.attrs.lead);
    // Remembered sources are content-based (text + hash of the following block), so blocks
    // outside the changed range keep valid `src` attrs and need no update.
    this.view.dispatch(closeHistory(tr));
  }

  /** End the current undo group (called when leaving rich mode). */
  closeHistory() {
    this.view.dispatch(closeHistory(this.view.state.tr));
  }

  undo(): boolean {
    return undo(this.view.state, this.view.dispatch);
  }
  redo(): boolean {
    return redo(this.view.state, this.view.dispatch);
  }
  focus() {
    this.view.focus();
  }
  destroy() {
    clearTimeout(this.timer);
    this.view.destroy();
  }
  run(cmd: Command) {
    return cmd(this.view.state, this.view.dispatch, this.view);
  }
}

export const pluginKey = new PluginKey("survey");
export { Plugin };
