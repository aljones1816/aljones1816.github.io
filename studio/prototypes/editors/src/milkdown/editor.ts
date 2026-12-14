/**
 * Baseline: Milkdown 7 (kit: commonmark + gfm presets, history) — remark/micromark underneath.
 * Directives via remark-directive + generic $node definitions (container, leaf, text).
 */
import { Editor, rootCtx, defaultValueCtx, editorViewCtx, serializerCtx, parserCtx } from "@milkdown/kit/core";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import { history } from "@milkdown/kit/plugin/history";
import { $node, $remark } from "@milkdown/kit/utils";
import directive from "remark-directive";

const remarkDirective = $remark("remarkDirective", () => directive);
const attrsToJSON = (a: Record<string, string> | undefined) => JSON.stringify(a ?? {});

function labelOf(node: any): { label: string | null; children: any[] } {
  const kids = node.children ?? [];
  if (kids[0]?.data?.directiveLabel) return { label: kids[0].children.map((c: any) => c.value ?? "").join(""), children: kids.slice(1) };
  return { label: null, children: kids };
}

const containerDirective = $node("containerDirective", () => ({
  group: "block",
  content: "block+",
  defining: true,
  attrs: { name: { default: "" }, attributes: { default: "{}" }, label: { default: null } },
  parseDOM: [{ tag: "div[data-directive]" }],
  toDOM: (n) => ["div", { "data-directive": n.attrs.name, class: `pm-directive pm-directive--${n.attrs.name}` }, 0],
  parseMarkdown: {
    match: (n) => n.type === "containerDirective",
    runner: (state, node: any, type) => {
      const { label, children } = labelOf(node);
      state.openNode(type, { name: node.name, attributes: attrsToJSON(node.attributes), label });
      state.next(children);
      state.closeNode();
    },
  },
  toMarkdown: {
    match: (n) => n.type.name === "containerDirective",
    runner: (state, node) => {
      state.openNode("containerDirective", undefined, { name: node.attrs.name, attributes: JSON.parse(node.attrs.attributes) });
      if (node.attrs.label !== null) {
        state.openNode("paragraph", undefined, { data: { directiveLabel: true } });
        state.addNode("text", undefined, node.attrs.label);
        state.closeNode();
      }
      state.next(node.content);
      state.closeNode();
    },
  },
}));

const leafDirective = $node("leafDirective", () => ({
  group: "block",
  atom: true,
  attrs: { name: { default: "" }, attributes: { default: "{}" }, label: { default: null } },
  parseDOM: [{ tag: "div[data-leaf]" }],
  toDOM: (n) => ["div", { "data-leaf": n.attrs.name, class: `pm-leaf pm-leaf--${n.attrs.name}` }, `::${n.attrs.name}`],
  parseMarkdown: {
    match: (n) => n.type === "leafDirective",
    runner: (state, node: any, type) => {
      const label = (node.children ?? []).map((c: any) => c.value ?? "").join("") || null;
      state.addNode(type, { name: node.name, attributes: attrsToJSON(node.attributes), label });
    },
  },
  toMarkdown: {
    match: (n) => n.type.name === "leafDirective",
    runner: (state, node) => {
      state.openNode("leafDirective", undefined, { name: node.attrs.name, attributes: JSON.parse(node.attrs.attributes) });
      if (node.attrs.label) state.addNode("text", undefined, node.attrs.label);
      state.closeNode();
    },
  },
}));

// remark-directive also recognises `:name` inside text ("note:important"); keep it as an atom so
// Milkdown does not throw on an unknown mdast node.
const textDirective = $node("textDirective", () => ({
  group: "inline",
  inline: true,
  atom: true,
  attrs: { name: { default: "" }, attributes: { default: "{}" }, label: { default: "" } },
  parseDOM: [{ tag: "span[data-text-directive]" }],
  toDOM: (n) => ["span", { "data-text-directive": n.attrs.name }, `:${n.attrs.name}`],
  parseMarkdown: {
    match: (n) => n.type === "textDirective",
    runner: (state, node: any, type) => state.addNode(type, { name: node.name, attributes: attrsToJSON(node.attributes), label: (node.children ?? []).map((c: any) => c.value ?? "").join("") }),
  },
  toMarkdown: {
    match: (n) => n.type.name === "textDirective",
    runner: (state, node) => {
      state.openNode("textDirective", undefined, { name: node.attrs.name, attributes: JSON.parse(node.attrs.attributes) });
      if (node.attrs.label) state.addNode("text", undefined, node.attrs.label);
      state.closeNode();
    },
  },
}));

export const milkdownDirectives = [remarkDirective, containerDirective, leafDirective, textDirective].flat();

export class MilkdownEditor {
  editor!: Editor;
  lastSerializeMs = 0;
  private constructor() {}
  static async create(mount: HTMLElement, body: string) {
    const me = new MilkdownEditor();
    me.editor = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, mount);
        ctx.set(defaultValueCtx, body);
      })
      .use(commonmark)
      .use(gfm)
      .use(history)
      .use(milkdownDirectives)
      .create();
    me.editor.action((ctx) => ctx.get(editorViewCtx).dom.classList.add("prose"));
    return me;
  }
  get view() {
    return this.editor.action((ctx) => ctx.get(editorViewCtx));
  }
  get markdown(): string {
    return this.editor.action((ctx) => {
      const t0 = performance.now();
      const md = ctx.get(serializerCtx)(ctx.get(editorViewCtx).state.doc);
      this.lastSerializeMs = performance.now() - t0;
      return md;
    });
  }
  setMarkdown(md: string) {
    this.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const doc = ctx.get(parserCtx)(md);
      view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content));
    });
  }
  destroy() {
    return this.editor.destroy();
  }
}
