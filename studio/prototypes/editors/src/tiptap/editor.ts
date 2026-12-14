/**
 * Baseline: Tiptap 3 (MIT core only, no Pro extensions) + @tiptap/markdown (marked-based).
 * Directives use our syntax through a custom marked tokenizer (Tiptap's createBlockMarkdownSpec
 * expects Pandoc-style `:::name {attrs}` with one fixed name, three colons and no label).
 */
import { Editor, Node } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TableKit } from "@tiptap/extension-table";
import { TaskList, TaskItem } from "@tiptap/extension-list";
import Image from "@tiptap/extension-image";
import { parseDirectiveHead, serializeAttributes } from "@survey-studio/render";

const ContainerDirective = Node.create({
  name: "containerDirective",
  group: "block",
  content: "block+",
  defining: true,
  addAttributes: () => ({ name: { default: "" }, attributes: { default: "[]" }, label: { default: null } }),
  parseHTML: () => [{ tag: "div[data-directive]" }],
  renderHTML: ({ node }) => ["div", { "data-directive": node.attrs.name, class: `pm-directive pm-directive--${node.attrs.name}` }, 0],
  markdownTokenizer: {
    name: "containerDirective",
    level: "block",
    start: (src: string) => src.match(/^ {0,3}:{3,}[a-zA-Z]/m)?.index ?? -1,
    tokenize(src: string, _tokens: unknown, lexer: any) {
      const open = /^ {0,3}(:{3,})([^\n]*)\n/.exec(src);
      if (!open) return undefined;
      const head = parseDirectiveHead(open[2].trim());
      if (!head) return undefined;
      // our rule: closes on a line of >= as many colons; nested openers deepen
      const lines = src.slice(open[0].length).split("\n");
      let depth = 1;
      let consumed = open[0].length;
      const body: string[] = [];
      for (const line of lines) {
        consumed += line.length + 1;
        const m = /^ {0,3}(:{3,})\s*(\S*)/.exec(line);
        if (m && m[2] === "" && m[1].length >= open[1].length) depth--;
        else if (m && m[2] && /^[a-zA-Z]/.test(m[2])) depth++;
        if (depth === 0) break;
        body.push(line);
      }
      if (depth !== 0) return undefined;
      const raw = src.slice(0, Math.min(consumed, src.length));
      return { type: "containerDirective", raw, name: head.name, attributes: head.attrs, label: head.label, tokens: lexer.blockTokens(body.join("\n")) };
    },
  },
  parseMarkdown: (token: any, h: any) => h.createNode("containerDirective", { name: token.name, attributes: JSON.stringify(token.attributes), label: token.label }, h.parseChildren(token.tokens ?? [])),
  renderMarkdown: (node: any, h: any) => {
    const label = node.attrs.label !== null ? `[${node.attrs.label}]` : "";
    return `:::${node.attrs.name}${label}${serializeAttributes(JSON.parse(node.attrs.attributes))}\n${h.renderChildren(node.content ?? [], "\n\n")}\n:::`;
  },
} as any);

const LeafDirective = Node.create({
  name: "leafDirective",
  group: "block",
  atom: true,
  addAttributes: () => ({ name: { default: "" }, attributes: { default: "[]" }, label: { default: null } }),
  parseHTML: () => [{ tag: "div[data-leaf]" }],
  renderHTML: ({ node }) => ["div", { "data-leaf": node.attrs.name, class: `pm-leaf pm-leaf--${node.attrs.name}` }, `::${node.attrs.name}`],
  markdownTokenizer: {
    name: "leafDirective",
    level: "block",
    start: (src: string) => src.match(/^ {0,3}::[a-zA-Z]/m)?.index ?? -1,
    tokenize(src: string) {
      const m = /^ {0,3}::([a-zA-Z][^\n]*)(?:\n|$)/.exec(src);
      if (!m) return undefined;
      const head = parseDirectiveHead(m[1].trim());
      if (!head) return undefined;
      return { type: "leafDirective", raw: m[0], name: head.name, attributes: head.attrs, label: head.label };
    },
  },
  parseMarkdown: (token: any, h: any) => h.createNode("leafDirective", { name: token.name, attributes: JSON.stringify(token.attributes), label: token.label }),
  renderMarkdown: (node: any) => `::${node.attrs.name}${node.attrs.label !== null ? `[${node.attrs.label}]` : ""}${serializeAttributes(JSON.parse(node.attrs.attributes))}`,
} as any);

export function tiptapExtensions() {
  return [StarterKit, Image.configure({ inline: true }), Markdown, TableKit, TaskList, TaskItem.configure({ nested: true }), ContainerDirective, LeafDirective];
}

export class TiptapEditor {
  editor: Editor;
  lastSerializeMs = 0;
  constructor(mount: HTMLElement, body: string) {
    this.editor = new Editor({ element: mount, extensions: tiptapExtensions(), content: body, contentType: "markdown" } as any);
    this.editor.view.dom.classList.add("prose");
  }
  get markdown(): string {
    const t0 = performance.now();
    const md = (this.editor as any).getMarkdown() as string;
    this.lastSerializeMs = performance.now() - t0;
    return md;
  }
  setMarkdown(md: string) {
    this.editor.commands.setContent(md, { contentType: "markdown" } as any);
  }
  destroy() {
    this.editor.destroy();
  }
}
