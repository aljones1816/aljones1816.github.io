/**
 * Block parser: CommonMark 0.31 block structure (the line-by-line container algorithm of the
 * reference implementation) plus GFM tables, GFM footnote definitions, `$$` math blocks and
 * generic block directives (`::leaf[label]{attrs}` and `:::container … :::`).
 */
import type { Attr, MdNode } from "./ast.ts";
import { parseInlines, type InlineContext, type RefDef, OPENTAG, CLOSETAG } from "./inline.ts";
import { normalizeLabel, reEscapable, unescapeString } from "./util.ts";

const CODE_INDENT = 4;
const reHtmlBlockOpen = [
  /./,
  /^<(?:script|pre|textarea|style)(?:\s|>|$)/i,
  /^<!--/,
  /^<[?]/,
  /^<![A-Za-z]/,
  /^<!\[CDATA\[/,
  /^<[/]?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[123456]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|[/]?[>]|$)/i,
  new RegExp("^(?:" + OPENTAG + "|" + CLOSETAG + ")\\s*$", "i"),
];
const reHtmlBlockClose = [/./, /<\/(?:script|pre|textarea|style)>/i, /-->/, /\?>/, />/, /\]\]>/];
const reThematicBreak = /^(?:\*[ \t]*){3,}$|^(?:_[ \t]*){3,}$|^(?:-[ \t]*){3,}$/;
const reATXHeadingMarker = /^#{1,6}(?:[ \t]+|$)/;
const reCodeFence = /^`{3,}(?!.*`)|^~{3,}/;
const reClosingCodeFence = /^(?:`{3,}|~{3,})(?=[ \t]*$)/;
const reSetextHeadingLine = /^(?:=+|-+)[ \t]*$/;
const reBulletListMarker = /^[*+-]/;
const reOrderedListMarker = /^(\d{1,9})([.)])/;
const reMathFence = /^(\${2,})([^$]*)$/;
const reFootnoteDef = /^\[\^([^\]\s]+)\]:/;
const reTaskMarker = /^\[([ xX])\](?=[ \t]|$)/;

interface ListData {
  type: "bullet" | "ordered";
  bulletChar?: string;
  start?: number;
  delimiter?: string;
  padding: number;
  markerOffset: number;
}

class BNode {
  type: string;
  parent: BNode | null = null;
  children: BNode[] = [];
  open = true;
  startLine: number;
  endLine = 0;
  content = "";
  // type-specific
  level = 0;
  setext = false;
  fenced = false;
  fenceChar = "";
  fenceLength = 0;
  fenceOffset = 0;
  info = "";
  htmlType = 0;
  listData?: ListData;
  label = "";
  name = "";
  attrs: Attr[] = [];
  rawLabel: string | null = null;
  tableRows: string[] = [];
  align: Array<"left" | "right" | "center" | null> = [];
  rawLines: string[] = [];
  closed = false;
  // after finalize
  literal = "";
  defs: Array<{ label: string; url: string; title: string | null; lines: number; raw: string }> = [];
  constructor(type: string, startLine: number) {
    this.type = type;
    this.startLine = startLine;
  }
  get last(): BNode | undefined {
    return this.children[this.children.length - 1];
  }
  append(c: BNode) {
    c.parent = this;
    this.children.push(c);
  }
}

const canContain: Record<string, (t: string) => boolean> = {
  document: (t) => t !== "item",
  list: (t) => t === "item",
  item: (t) => t !== "item",
  blockquote: (t) => t !== "item",
  footnoteDefinition: (t) => t !== "item",
  containerDirective: (t) => t !== "item",
};
const acceptsLines = new Set(["paragraph", "code", "html", "table", "math"]);

export interface ParseOptions {
  smart?: boolean;
  /** GFM extended autolinks (www., http://, emails). Default true. */
  autolinkLiterals?: boolean;
  /** Document-level context when parsing a fragment (link definitions, footnote labels). */
  context?: { refs: Map<string, RefDef>; footnotes: Set<string> };
}

export interface ParsedBody {
  tree: MdNode;
  refs: Map<string, RefDef>;
  footnotes: Set<string>;
}

export function parseBlocks(input: string, opts: ParseOptions = {}): ParsedBody {
  const p = new BlockParser();
  if (opts.context) {
    for (const [k, v] of opts.context.refs) p.refs.set(k, v);
    for (const f of opts.context.footnotes) p.footnotes.add(f);
  }
  const doc = p.parse(input);
  const ctx: InlineContext = { refs: p.refs, footnotes: p.footnotes, smart: !!opts.smart, autolinkLiterals: opts.autolinkLiterals !== false };
  const tree: MdNode = { type: "root", children: doc.children.flatMap((c) => convert(c, ctx)) };
  return { tree, refs: p.refs, footnotes: p.footnotes };
}

class BlockParser {
  doc = new BNode("document", 0);
  tip: BNode = this.doc;
  oldtip: BNode = this.doc;
  lastMatchedContainer: BNode = this.doc;
  currentLine = "";
  lineNumber = -1;
  offset = 0;
  column = 0;
  nextNonspace = 0;
  nextNonspaceColumn = 0;
  indent = 0;
  indented = false;
  blank = false;
  partiallyConsumedTab = false;
  allClosed = true;
  refs = new Map<string, RefDef>();
  footnotes = new Set<string>();
  lines: string[] = [];

  parse(input: string): BNode {
    let src = input.replace(/\r\n?/g, "\n");
    if (src.endsWith("\n")) src = src.slice(0, -1);
    this.lines = src.split("\n");
    if (input === "") this.lines = [];
    for (const ln of this.lines) this.incorporateLine(ln);
    while (this.tip !== this.doc) this.finalize(this.tip, this.lineNumber);
    this.finalize(this.doc, this.lineNumber);
    return this.doc;
  }

  // ---- position helpers (CommonMark tab semantics) ----
  findNextNonspace() {
    const ln = this.currentLine;
    let i = this.offset;
    let cols = this.column;
    let c: string;
    while ((c = ln.charAt(i)) !== "") {
      if (c === " ") {
        i++;
        cols++;
      } else if (c === "\t") {
        i++;
        cols += 4 - (cols % 4);
      } else break;
    }
    this.blank = c === "";
    this.nextNonspace = i;
    this.nextNonspaceColumn = cols;
    this.indent = cols - this.column;
    this.indented = this.indent >= CODE_INDENT;
  }
  advanceNextNonspace() {
    this.offset = this.nextNonspace;
    this.column = this.nextNonspaceColumn;
    this.partiallyConsumedTab = false;
  }
  advanceOffset(count: number, columns: boolean) {
    const ln = this.currentLine;
    let c: string | undefined;
    while (count > 0 && (c = ln[this.offset])) {
      if (c === "\t") {
        const charsToTab = 4 - (this.column % 4);
        if (columns) {
          this.partiallyConsumedTab = charsToTab > count;
          const adv = charsToTab > count ? count : charsToTab;
          this.column += adv;
          this.offset += this.partiallyConsumedTab ? 0 : 1;
          count -= adv;
        } else {
          this.partiallyConsumedTab = false;
          this.column += charsToTab;
          this.offset += 1;
          count -= 1;
        }
      } else {
        this.partiallyConsumedTab = false;
        this.offset += 1;
        this.column += 1;
        count -= 1;
      }
    }
  }
  addLine() {
    if (this.partiallyConsumedTab) {
      this.offset += 1;
      const charsToTab = 4 - (this.column % 4);
      this.tip.content += " ".repeat(charsToTab);
    }
    this.tip.content += this.currentLine.slice(this.offset) + "\n";
    this.tip.endLine = this.lineNumber;
  }
  addChild(type: string, _offset: number): BNode {
    while (!(canContain[this.tip.type]?.(type) ?? false)) this.finalize(this.tip, this.lineNumber - 1);
    const b = new BNode(type, this.lineNumber);
    b.endLine = this.lineNumber;
    this.tip.append(b);
    this.tip = b;
    return b;
  }
  closeUnmatchedBlocks() {
    if (!this.allClosed) {
      while (this.oldtip !== this.lastMatchedContainer) {
        const parent = this.oldtip.parent!;
        this.finalize(this.oldtip, this.lineNumber - 1);
        this.oldtip = parent;
      }
      this.allClosed = true;
    }
  }

  // ---- continuation ----
  continueBlock(c: BNode): 0 | 1 | 2 {
    const ln = this.currentLine;
    switch (c.type) {
      case "document":
        return 0;
      case "list":
        return 0;
      case "item": {
        const ld = c.listData!;
        if (this.blank) {
          if (c.children.length === 0) return 1;
          this.advanceNextNonspace();
        } else if (this.indent >= ld.markerOffset + ld.padding) {
          this.advanceOffset(ld.markerOffset + ld.padding, true);
        } else return 1;
        return 0;
      }
      case "footnoteDefinition":
        if (this.blank) {
          if (c.children.length === 0) return 1;
          this.advanceNextNonspace();
        } else if (this.indent >= CODE_INDENT) {
          this.advanceOffset(CODE_INDENT, true);
        } else return 1;
        return 0;
      case "blockquote":
        if (!this.indented && ln.charAt(this.nextNonspace) === ">") {
          this.advanceNextNonspace();
          this.advanceOffset(1, false);
          if (/[ \t]/.test(ln.charAt(this.offset))) this.advanceOffset(1, true);
          return 0;
        }
        return 1;
      case "containerDirective": {
        const m = !this.indented ? /^(:{3,})[ \t]*$/.exec(ln.slice(this.nextNonspace)) : null;
        if (m && m[1].length >= c.fenceLength) {
          // Close every open descendant, then the container itself.
          let b: BNode | null = this.tip;
          while (b && b !== c) {
            const parent: BNode | null = b.parent;
            if (b.open) this.finalize(b, this.lineNumber - 1);
            b = parent;
          }
          c.closed = true;
          this.finalize(c, this.lineNumber);
          return 2;
        }
        let i = c.fenceOffset;
        while (i > 0 && /[ \t]/.test(ln.charAt(this.offset))) {
          this.advanceOffset(1, true);
          i--;
        }
        return 0;
      }
      case "heading":
      case "thematicBreak":
      case "leafDirective":
        return 1;
      case "code": {
        if (c.fenced) {
          const m = this.indent <= 3 && ln.charAt(this.nextNonspace) === c.fenceChar ? reClosingCodeFence.exec(ln.slice(this.nextNonspace)) : null;
          if (m && m[0].length >= c.fenceLength) {
            c.closed = true;
            c.endLine = this.lineNumber;
            this.finalize(c, this.lineNumber);
            return 2;
          }
          let i = c.fenceOffset;
          while (i > 0 && /[ \t]/.test(ln.charAt(this.offset))) {
            this.advanceOffset(1, true);
            i--;
          }
          return 0;
        }
        if (this.indent >= CODE_INDENT) this.advanceOffset(CODE_INDENT, true);
        else if (this.blank) this.advanceNextNonspace();
        else return 1;
        return 0;
      }
      case "math": {
        const m = this.indent <= 3 ? /^(\${2,})[ \t]*$/.exec(ln.slice(this.nextNonspace)) : null;
        if (m && m[1].length >= c.fenceLength) {
          c.closed = true;
          c.endLine = this.lineNumber;
          this.finalize(c, this.lineNumber);
          return 2;
        }
        let i = c.fenceOffset;
        while (i > 0 && /[ \t]/.test(ln.charAt(this.offset))) {
          this.advanceOffset(1, true);
          i--;
        }
        return 0;
      }
      case "html":
        return this.blank && (c.htmlType === 6 || c.htmlType === 7) ? 1 : 0;
      case "paragraph":
        return this.blank ? 1 : 0;
      case "table":
        return this.blank ? 1 : 0;
    }
    return 1;
  }

  // ---- block starts: 0 = no match, 1 = container matched, 2 = leaf matched ----
  blockStarts: Array<(container: BNode) => 0 | 1 | 2> = [
    // block quote
    () => {
      if (!this.indented && this.currentLine.charAt(this.nextNonspace) === ">") {
        this.advanceNextNonspace();
        this.advanceOffset(1, false);
        if (/[ \t]/.test(this.currentLine.charAt(this.offset))) this.advanceOffset(1, true);
        this.closeUnmatchedBlocks();
        this.addChild("blockquote", this.nextNonspace);
        return 1;
      }
      return 0;
    },
    // ATX heading
    () => {
      const m = !this.indented ? reATXHeadingMarker.exec(this.currentLine.slice(this.nextNonspace)) : null;
      if (!m) return 0;
      this.advanceNextNonspace();
      this.advanceOffset(m[0].length, false);
      this.closeUnmatchedBlocks();
      const h = this.addChild("heading", this.nextNonspace);
      h.level = m[0].trim().length;
      h.content = this.currentLine
        .slice(this.offset)
        .replace(/^[ \t]*#+[ \t]*$/, "")
        .replace(/[ \t]+#+[ \t]*$/, "");
      this.advanceOffset(this.currentLine.length - this.offset, false);
      return 2;
    },
    // fenced code
    () => {
      const m = !this.indented ? reCodeFence.exec(this.currentLine.slice(this.nextNonspace)) : null;
      if (!m) return 0;
      this.closeUnmatchedBlocks();
      const c = this.addChild("code", this.nextNonspace);
      c.fenced = true;
      c.fenceLength = m[0].length;
      c.fenceChar = m[0][0];
      c.fenceOffset = this.indent;
      this.advanceNextNonspace();
      this.advanceOffset(m[0].length, false);
      return 2;
    },
    // math block
    () => {
      const m = !this.indented ? reMathFence.exec(this.currentLine.slice(this.nextNonspace)) : null;
      if (!m) return 0;
      this.closeUnmatchedBlocks();
      const c = this.addChild("math", this.nextNonspace);
      c.fenceLength = m[1].length;
      c.fenceOffset = this.indent;
      c.info = m[2].trim();
      this.advanceOffset(this.currentLine.length - this.offset, false);
      return 2;
    },
    // HTML block
    (container) => {
      if (this.indented || this.currentLine.charAt(this.nextNonspace) !== "<") return 0;
      const s = this.currentLine.slice(this.nextNonspace);
      for (let t = 1; t <= 7; t++) {
        if (reHtmlBlockOpen[t].test(s) && (t < 7 || (container.type !== "paragraph" && !(!this.allClosed && !this.blank && this.tip.type === "paragraph")))) {
          this.closeUnmatchedBlocks();
          const b = this.addChild("html", this.offset);
          b.htmlType = t;
          return 2;
        }
      }
      return 0;
    },
    // GFM table (delimiter row under a one-line-or-more paragraph)
    (container) => {
      if (this.indented || container.type !== "paragraph" || container !== this.tip) return 0;
      const rest = this.currentLine.slice(this.nextNonspace);
      const align = parseDelimiterRow(rest);
      if (!align) return 0;
      const lines = container.content.replace(/\n$/, "").split("\n");
      const header = lines[lines.length - 1];
      const cells = splitRow(header);
      if (cells.length !== align.length) return 0;
      if (!rest.includes("|") && !header.includes("|")) return 0;
      this.closeUnmatchedBlocks();
      const parent = container.parent!;
      const table = new BNode("table", this.lineNumber - 1);
      table.align = align;
      table.tableRows = [header];
      table.rawLines = [rest];
      table.endLine = this.lineNumber;
      if (lines.length > 1) {
        container.content = lines.slice(0, -1).join("\n") + "\n";
        container.endLine = this.lineNumber - 2;
        this.finalize(container, this.lineNumber - 2);
        parent.append(table);
      } else {
        parent.children.splice(parent.children.indexOf(container), 1);
        parent.append(table);
      }
      // Paragraph start may have been a link reference definition; finalize handles it.
      this.tip = table;
      this.advanceOffset(this.currentLine.length - this.offset, false);
      return 2;
    },
    // setext heading
    (container) => {
      const m = !this.indented && container.type === "paragraph" ? reSetextHeadingLine.exec(this.currentLine.slice(this.nextNonspace)) : null;
      if (!m) return 0;
      this.closeUnmatchedBlocks();
      // resolve link reference definitions first
      const defs = extractDefinitions(container.content, this.refs);
      const content = container.content.slice(defs.consumed);
      if (content.length > 0) {
        const h = new BNode("heading", container.startLine);
        h.level = m[0][0] === "=" ? 1 : 2;
        h.setext = true;
        h.content = content;
        h.endLine = this.lineNumber;
        h.defs = defs.defs;
        h.info = m[0].trim();
        const parent = container.parent!;
        parent.children[parent.children.indexOf(container)] = h;
        h.parent = parent;
        h.open = true;
        this.tip = h;
        this.advanceOffset(this.currentLine.length - this.offset, false);
        return 2;
      }
      return 0;
    },
    // thematic break
    () => {
      if (this.indented || !reThematicBreak.test(this.currentLine.slice(this.nextNonspace))) return 0;
      this.closeUnmatchedBlocks();
      const b = this.addChild("thematicBreak", this.nextNonspace);
      b.info = this.currentLine.slice(this.nextNonspace).trim();
      this.advanceOffset(this.currentLine.length - this.offset, false);
      return 2;
    },
    // list item
    (container) => {
      if (this.indented && container.type !== "list") return 0;
      const data = this.parseListMarker(container);
      if (!data) return 0;
      this.closeUnmatchedBlocks();
      if (this.tip.type !== "list" || !listsMatch(this.tip.listData!, data)) {
        const l = this.addChild("list", this.nextNonspace);
        l.listData = data;
      }
      const item = this.addChild("item", this.nextNonspace);
      item.listData = data;
      return 1;
    },
    // footnote definition
    (container) => {
      if (this.indented || container.type === "paragraph") return 0;
      const m = reFootnoteDef.exec(this.currentLine.slice(this.nextNonspace));
      if (!m) return 0;
      this.closeUnmatchedBlocks();
      const b = this.addChild("footnoteDefinition", this.nextNonspace);
      b.label = m[1];
      this.footnotes.add(normalizeLabel(m[1]));
      this.advanceNextNonspace();
      this.advanceOffset(m[0].length, true);
      if (/[ \t]/.test(this.currentLine.charAt(this.offset))) this.advanceOffset(1, true);
      return 1;
    },
    // container directive
    () => {
      if (this.indented) return 0;
      const rest = this.currentLine.slice(this.nextNonspace);
      const m = /^(:{3,})(?=[a-zA-Z])/.exec(rest);
      if (!m) return 0;
      const head = parseDirectiveHead(rest.slice(m[1].length));
      if (!head) return 0;
      this.closeUnmatchedBlocks();
      const b = this.addChild("containerDirective", this.nextNonspace);
      b.fenceLength = m[1].length;
      b.fenceOffset = this.indent;
      b.name = head.name;
      b.attrs = head.attrs;
      b.rawLabel = head.label;
      this.advanceOffset(this.currentLine.length - this.offset, false);
      return 1;
    },
    // leaf directive
    () => {
      if (this.indented) return 0;
      const rest = this.currentLine.slice(this.nextNonspace);
      if (!/^::(?=[a-zA-Z])/.test(rest)) return 0;
      const head = parseDirectiveHead(rest.slice(2));
      if (!head) return 0;
      this.closeUnmatchedBlocks();
      const b = this.addChild("leafDirective", this.nextNonspace);
      b.name = head.name;
      b.attrs = head.attrs;
      b.rawLabel = head.label;
      this.advanceOffset(this.currentLine.length - this.offset, false);
      return 2;
    },
    // indented code
    () => {
      if (this.indented && this.tip.type !== "paragraph" && !this.blank) {
        this.advanceOffset(CODE_INDENT, true);
        this.closeUnmatchedBlocks();
        this.addChild("code", this.offset);
        return 2;
      }
      return 0;
    },
  ];

  parseListMarker(container: BNode): ListData | null {
    const rest = this.currentLine.slice(this.nextNonspace);
    let m: RegExpExecArray | null;
    const data: ListData = { type: "bullet", padding: 0, markerOffset: this.indent };
    if (this.indent >= 4) return null;
    if ((m = reBulletListMarker.exec(rest))) {
      data.type = "bullet";
      data.bulletChar = m[0][0];
    } else if ((m = reOrderedListMarker.exec(rest)) && (container.type !== "paragraph" || m[1] === "1")) {
      data.type = "ordered";
      data.start = parseInt(m[1], 10);
      data.delimiter = m[2];
    } else return null;
    const nextc = this.currentLine.charAt(this.nextNonspace + m[0].length);
    if (!(nextc === "" || nextc === "\t" || nextc === " ")) return null;
    if (container.type === "paragraph" && !/[^ \t]/.test(this.currentLine.slice(this.nextNonspace + m[0].length))) return null;
    this.advanceNextNonspace();
    this.advanceOffset(m[0].length, true);
    const spacesStartCol = this.column;
    const spacesStartOffset = this.offset;
    let c: string;
    do {
      this.advanceOffset(1, true);
      c = this.currentLine.charAt(this.offset);
    } while (this.column - spacesStartCol < 5 && (c === " " || c === "\t"));
    const blankItem = this.currentLine.charAt(this.offset) === "";
    const spacesAfter = this.column - spacesStartCol;
    if (spacesAfter >= 5 || spacesAfter < 1 || blankItem) {
      data.padding = m[0].length + 1;
      this.column = spacesStartCol;
      this.offset = spacesStartOffset;
      if (/[ \t]/.test(this.currentLine.charAt(this.offset))) this.advanceOffset(1, true);
    } else data.padding = m[0].length + spacesAfter;
    return data;
  }

  incorporateLine(ln: string) {
    let allMatched = true;
    let container: BNode = this.doc;
    this.oldtip = this.tip;
    this.offset = 0;
    this.column = 0;
    this.blank = false;
    this.partiallyConsumedTab = false;
    this.lineNumber += 1;
    if (ln.includes("\u0000")) ln = ln.replace(/\0/g, "�");
    this.currentLine = ln;
    let last: BNode | undefined;
    while ((last = container.last) && last.open) {
      container = last;
      this.findNextNonspace();
      const r = this.continueBlock(container);
      if (r === 2) return;
      if (r === 1) {
        allMatched = false;
        container = container.parent!;
        break;
      }
    }
    void allMatched;
    this.allClosed = container === this.oldtip;
    this.lastMatchedContainer = container;
    let matchedLeaf = container.type !== "paragraph" && container.type !== "table" && acceptsLines.has(container.type);
    while (!matchedLeaf) {
      this.findNextNonspace();
      if (!this.indented && !/^[#`~*+_=<>0-9\-:$[|]/.test(ln.slice(this.nextNonspace))) {
        this.advanceNextNonspace();
        break;
      }
      let i = 0;
      for (; i < this.blockStarts.length; i++) {
        const res = this.blockStarts[i](container);
        if (res === 1) {
          container = this.tip;
          break;
        } else if (res === 2) {
          container = this.tip;
          matchedLeaf = true;
          break;
        }
      }
      if (i === this.blockStarts.length) {
        this.advanceNextNonspace();
        break;
      }
    }
    if (!this.allClosed && !this.blank && this.tip.type === "paragraph") {
      this.addLine(); // lazy continuation
    } else {
      this.closeUnmatchedBlocks();
      const t = container.type;
      if (acceptsLines.has(t)) {
        if (t === "table") {
          if (container.tableRows.length && container.endLine === this.lineNumber) {
            // the delimiter row itself; already consumed
          } else {
            container.tableRows.push(ln.slice(this.offset));
            container.endLine = this.lineNumber;
          }
        } else if ((t === "code" && container.fenced && container.startLine === this.lineNumber) || (t === "math" && container.startLine === this.lineNumber)) {
          // opening fence line: the rest is the info string
          if (t === "code") container.info = ln.slice(this.offset);
        } else {
          this.addLine();
        }
        if (t === "html" && container.htmlType >= 1 && container.htmlType <= 5 && reHtmlBlockClose[container.htmlType].test(ln.slice(this.offset))) {
          this.finalize(container, this.lineNumber);
        }
      } else if (this.offset < ln.length && !this.blank) {
        container = this.addChild("paragraph", this.offset);
        this.advanceNextNonspace();
        this.addLine();
      }
    }
  }

  finalize(block: BNode, lineNumber: number) {
    const above = block.parent;
    block.open = false;
    if (!block.endLine || block.endLine < block.startLine) block.endLine = Math.max(block.startLine, lineNumber);
    switch (block.type) {
      case "paragraph": {
        const r = extractDefinitions(block.content, this.refs);
        block.defs = r.defs;
        block.content = block.content.slice(r.consumed);
        break;
      }
      case "code":
        if (block.fenced) {
          block.info = unescapeString(block.info.trim());
          block.literal = block.content;
        } else {
          const lines = block.content.split("\n");
          while (lines.length && /^[ \t]*$/.test(lines[lines.length - 1])) lines.pop();
          block.literal = lines.join("\n") + "\n";
          block.endLine = block.startLine + lines.length - 1;
        }
        break;
      case "math":
        block.literal = block.content;
        break;
      case "html":
        block.literal = block.content.replace(/\n$/, "");
        break;
      case "item":
      case "list":
      case "blockquote":
      case "footnoteDefinition":
        if (block.type === "blockquote") block.endLine = Math.max(block.startLine, lineNumber, block.last?.endLine ?? 0);
        else if (block.children.length) block.endLine = Math.max(block.startLine, block.last!.endLine);
        else block.endLine = block.startLine;
        if (block.type === "list") block.endLine = block.last!.endLine;
        break;
      case "containerDirective":
        if (!block.closed) block.endLine = block.children.length ? Math.max(block.last!.endLine, block.startLine) : block.startLine;
        break;
    }
    this.tip = above ?? this.doc;
  }
}

function listsMatch(a: ListData, b: ListData) {
  return a.type === b.type && a.delimiter === b.delimiter && a.bulletChar === b.bulletChar;
}

// ---- link reference definitions ----
const reSpnl = /^ *(?:\n *)?/;
function extractDefinitions(content: string, refs: Map<string, RefDef>) {
  const defs: BNode["defs"] = [];
  let consumed = 0;
  while (content.charAt(consumed) === "[") {
    const r = parseReference(content.slice(consumed));
    if (!r) break;
    const norm = normalizeLabel(r.label);
    if (!refs.has(norm)) refs.set(norm, { url: r.url, title: r.title, label: r.label });
    const raw = content.slice(consumed, consumed + r.length);
    defs.push({ label: r.label, url: r.url, title: r.title, lines: (raw.match(/\n/g) ?? []).length, raw });
    consumed += r.length;
  }
  return { defs, consumed };
}

function parseReference(s: string): { label: string; url: string; title: string | null; length: number } | null {
  let pos = 0;
  const lm = /^\[(?:[^\\[\]]|\\[\s\S]){0,1000}\]/.exec(s);
  if (!lm) return null;
  const rawLabel = lm[0];
  pos = rawLabel.length;
  if (s[pos] !== ":") return null;
  pos++;
  pos += reSpnl.exec(s.slice(pos))![0].length;
  // destination
  let url: string;
  const braces = /^<(?:[^<>\n\\\x00]|\\.)*>/.exec(s.slice(pos));
  if (braces) {
    url = unescapeString(braces[0].slice(1, -1));
    pos += braces[0].length;
  } else {
    if (s[pos] === "<") return null;
    const start = pos;
    let open = 0;
    while (pos < s.length) {
      const c = s[pos];
      if (c === "\\" && reEscapable.test(s.charAt(pos + 1))) pos += 2;
      else if (c === "(") {
        open++;
        pos++;
      } else if (c === ")") {
        if (open < 1) break;
        open--;
        pos++;
      } else if (/[\s\x00-\x1f\x7f]/.test(c)) break;
      else pos++;
    }
    if (pos === start || open !== 0) return null;
    url = unescapeString(s.slice(start, pos));
  }
  const beforeTitle = pos;
  pos += reSpnl.exec(s.slice(pos))![0].length;
  let title: string | null = null;
  if (pos !== beforeTitle) {
    const tm = /^(?:"(?:\\[\s\S]|[^"\\\x00])*"|'(?:\\[\s\S]|[^'\\\x00])*'|\((?:\\[\s\S]|[^()\\\x00])*\))/.exec(s.slice(pos));
    if (tm) {
      title = unescapeString(tm[0].slice(1, -1));
      pos += tm[0].length;
    }
  }
  if (title === null) pos = beforeTitle;
  let eol = /^[ \t]*(?:\n|$)/.exec(s.slice(pos));
  if (!eol) {
    if (title === null) return null;
    title = null;
    pos = beforeTitle;
    eol = /^[ \t]*(?:\n|$)/.exec(s.slice(pos));
    if (!eol) return null;
  }
  pos += eol[0].length;
  const label = rawLabel.slice(1, -1);
  if (normalizeLabel(label) === "") return null;
  return { label, url, title, length: pos };
}

// ---- tables ----
function parseDelimiterRow(line: string): Array<"left" | "right" | "center" | null> | null {
  const t = line.trim();
  if (!/^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$/.test(t)) return null;
  if (!t.includes("-")) return null;
  return splitRow(t).map((c) => {
    const l = c.startsWith(":");
    const r = c.endsWith(":");
    return l && r ? "center" : l ? "left" : r ? "right" : null;
  });
}

export function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && s[i + 1] === "|") {
      cur += "\\|";
      i++;
    } else if (c === "|") {
      cells.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

// ---- directives ----
export function parseDirectiveHead(s: string): { name: string; label: string | null; attrs: Attr[] } | null {
  const nm = /^[a-zA-Z][a-zA-Z0-9_-]*/.exec(s);
  if (!nm) return null;
  let pos = nm[0].length;
  let label: string | null = null;
  if (s[pos] === "[") {
    let depth = 0;
    let i = pos;
    for (; i < s.length; i++) {
      const c = s[i];
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === "[") depth++;
      else if (c === "]") {
        depth--;
        if (depth === 0) break;
      }
    }
    if (i >= s.length) return null;
    label = s.slice(pos + 1, i);
    pos = i + 1;
  }
  let attrs: Attr[] = [];
  if (s[pos] === "{") {
    const r = parseAttributes(s.slice(pos));
    if (!r) return null;
    attrs = r.attrs;
    pos += r.length;
  }
  if (!/^[ \t]*$/.test(s.slice(pos))) return null;
  return { name: nm[0], label, attrs };
}

export function parseAttributes(s: string): { attrs: Attr[]; length: number } | null {
  if (s[0] !== "{") return null;
  const attrs: Attr[] = [];
  let i = 1;
  const ws = () => {
    while (i < s.length && /[ \t]/.test(s[i])) i++;
  };
  for (;;) {
    ws();
    if (i >= s.length) return null;
    if (s[i] === "}") return { attrs, length: i + 1 };
    if (s[i] === "#" || s[i] === ".") {
      const kind = s[i];
      const m = /^[^\s"'<=>`}.#]+/.exec(s.slice(i + 1));
      if (!m) return null;
      attrs.push([kind === "#" ? "id" : "class", m[0]]);
      i += 1 + m[0].length;
      continue;
    }
    const km = /^[a-zA-Z_:][a-zA-Z0-9_.:-]*/.exec(s.slice(i));
    if (!km) return null;
    i += km[0].length;
    ws();
    if (s[i] !== "=") {
      attrs.push([km[0], null]);
      continue;
    }
    i++;
    ws();
    const q = s[i];
    if (q === '"' || q === "'") {
      const end = s.indexOf(q, i + 1);
      if (end === -1) return null;
      attrs.push([km[0], unescapeString(s.slice(i + 1, end))]);
      i = end + 1;
    } else {
      const vm = /^[^\s"'=<>`}]+/.exec(s.slice(i));
      if (!vm) return null;
      attrs.push([km[0], unescapeString(vm[0])]);
      i += vm[0].length;
    }
  }
}

// ---- conversion to MdNode ----
function convert(b: BNode, ctx: InlineContext): MdNode[] {
  const pos: [number, number] = [b.startLine, Math.max(b.startLine, b.endLine)];
  const kids = () => b.children.flatMap((c) => convert(c, ctx));
  switch (b.type) {
    case "paragraph": {
      const out: MdNode[] = [];
      let line = b.startLine;
      for (const d of b.defs) {
        out.push({ type: "definition", identifier: normalizeLabel(d.label), label: d.label, url: d.url, title: d.title, pos: [line, line + Math.max(0, d.lines - 1)] });
        line += d.lines;
      }
      const text = b.content.trim();
      if (text) out.push({ type: "paragraph", children: parseInlines(text, ctx), pos: [line, pos[1]] });
      return out;
    }
    case "heading": {
      const out: MdNode[] = b.defs.map((d) => ({ type: "definition", identifier: normalizeLabel(d.label), label: d.label, url: d.url, title: d.title }));
      const node: MdNode = { type: "heading", depth: b.level, children: parseInlines(b.content.trim(), ctx), pos };
      if (b.setext) node.style = { setext: b.info };
      out.push(node);
      return out;
    }
    case "thematicBreak":
      return [{ type: "thematicBreak", pos, style: { raw: b.info } }];
    case "blockquote":
      return [{ type: "blockquote", children: kids(), pos }];
    case "list": {
      const ld = b.listData!;
      const items = b.children;
      let spread = false;
      for (let i = 0; i < items.length && !spread; i++) {
        const it = items[i];
        if (i + 1 < items.length && it.endLine !== items[i + 1].startLine - 1) spread = true;
        for (let j = 0; j + 1 < it.children.length && !spread; j++) {
          if (it.children[j].endLine !== it.children[j + 1].startLine - 1) spread = true;
        }
      }
      const node: MdNode = {
        type: "list",
        ordered: ld.type === "ordered",
        start: ld.type === "ordered" ? ld.start ?? 1 : null,
        spread,
        children: items.map((it) => {
          const children = it.children.flatMap((c) => convert(c, ctx));
          let checked: boolean | null = null;
          const first = children[0];
          if (first && first.type === "paragraph" && first.children?.[0]?.type === "text") {
            const t = first.children[0];
            const m = reTaskMarker.exec(t.value!);
            if (m && (t.value!.length > 3 || first.children.length > 1)) {
              checked = m[1] !== " ";
              t.value = t.value!.slice(3).replace(/^[ \t]/, "");
              if (!t.value) first.children.shift();
            }
          }
          return { type: "listItem", spread, checked, children, pos: [it.startLine, Math.max(it.startLine, it.endLine)] as [number, number] };
        }),
        pos,
        style: ld.type === "ordered" ? { delimiter: ld.delimiter } : { bullet: ld.bulletChar },
      };
      return [node];
    }
    case "code": {
      const info = b.info;
      const sp = info.search(/\s/);
      const node: MdNode = {
        type: "code",
        lang: b.fenced && info ? (sp === -1 ? info : info.slice(0, sp)) : null,
        meta: b.fenced && sp !== -1 ? info.slice(sp + 1).trim() || null : null,
        value: b.literal.replace(/\n$/, ""),
        pos,
        style: b.fenced ? { fence: b.fenceChar.repeat(b.fenceLength) } : { indented: true },
      };
      return [node];
    }
    case "math":
      return [{ type: "math", value: b.literal.replace(/\n$/, ""), meta: b.info || null, pos, style: { fence: "$".repeat(b.fenceLength) } }];
    case "html":
      return [{ type: "html", value: b.literal, pos }];
    case "table": {
      const width = b.align.length;
      const rows = b.tableRows.map((r) => {
        const cells = splitRow(r).slice(0, width);
        while (cells.length < width) cells.push("");
        return {
          type: "tableRow",
          children: cells.map((c) => ({ type: "tableCell", children: parseInlines(c.replace(/\\\|/g, "|"), ctx) })),
        } as MdNode;
      });
      return [{ type: "table", align: b.align, children: rows, pos, style: { delimiter: b.rawLines[0] } }];
    }
    case "footnoteDefinition":
      return [{ type: "footnoteDefinition", identifier: normalizeLabel(b.label), label: b.label, children: kids(), pos }];
    case "containerDirective":
    case "leafDirective": {
      const node: MdNode = {
        type: b.type,
        name: b.name,
        attributes: b.attrs,
        rawLabel: b.rawLabel,
        labelChildren: b.rawLabel !== null ? parseInlines(b.rawLabel, ctx) : undefined,
        children: b.type === "containerDirective" ? kids() : [],
        pos,
      };
      if (b.type === "containerDirective") node.style = { fence: ":".repeat(b.fenceLength), unclosed: !b.closed || undefined };
      return [node];
    }
  }
  return [];
}
