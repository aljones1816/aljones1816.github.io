/**
 * Inline parser: CommonMark 0.31 inlines (the delimiter-stack algorithm from the reference
 * implementation) plus GFM strikethrough, GFM autolink literals, GFM footnote references and
 * `$$…$$` inline math. Optional smart punctuation (used only when rendering).
 */
import type { MdNode } from "./ast.ts";
import {
  decodeEntity,
  normalizeLabel,
  reEntityHere,
  reEscapable,
  rePunctuation,
  reUnicodeWhitespace,
  unescapeString,
} from "./util.ts";

export interface RefDef {
  url: string;
  title: string | null;
  label: string;
}
export interface InlineContext {
  refs: Map<string, RefDef>;
  footnotes: Set<string>;
  smart: boolean;
  autolinkLiterals?: boolean;
}

// Linked inline node used during parsing.
class INode {
  type: string;
  literal = "";
  parent: INode | null = null;
  first: INode | null = null;
  last: INode | null = null;
  next: INode | null = null;
  prev: INode | null = null;
  extra: Partial<MdNode> = {};
  constructor(type: string, literal = "") {
    this.type = type;
    this.literal = literal;
  }
  append(child: INode) {
    child.unlink();
    child.parent = this;
    if (this.last) {
      this.last.next = child;
      child.prev = this.last;
      this.last = child;
    } else {
      this.first = this.last = child;
    }
  }
  insertAfter(sibling: INode) {
    sibling.unlink();
    sibling.next = this.next;
    if (sibling.next) sibling.next.prev = sibling;
    sibling.prev = this;
    this.next = sibling;
    sibling.parent = this.parent;
    if (!sibling.next && sibling.parent) sibling.parent.last = sibling;
  }
  unlink() {
    if (this.prev) this.prev.next = this.next;
    else if (this.parent) this.parent.first = this.next;
    if (this.next) this.next.prev = this.prev;
    else if (this.parent) this.parent.last = this.prev;
    this.parent = this.next = this.prev = null;
  }
}

interface Delim {
  cc: string;
  numdelims: number;
  origdelims: number;
  node: INode;
  previous: Delim | null;
  next: Delim | null;
  canOpen: boolean;
  canClose: boolean;
}
interface Bracket {
  node: INode;
  previous: Bracket | null;
  previousDelimiter: Delim | null;
  index: number;
  image: boolean;
  active: boolean;
  bracketAfter: boolean;
}

const TAGNAME = "[A-Za-z][A-Za-z0-9-]*";
const ATTRIBUTENAME = "[a-zA-Z_:][a-zA-Z0-9:._-]*";
const UNQUOTEDVALUE = "[^\"'=<>`\\x00-\\x20]+";
const ATTRIBUTEVALUE = "(?:" + UNQUOTEDVALUE + "|'[^']*'|\"[^\"]*\")";
const ATTRIBUTE = "(?:\\s+" + ATTRIBUTENAME + "(?:\\s*=\\s*" + ATTRIBUTEVALUE + ")?)";
export const OPENTAG = "<" + TAGNAME + ATTRIBUTE + "*\\s*/?>";
export const CLOSETAG = "</" + TAGNAME + "\\s*[>]";
const HTMLCOMMENT = "<!-->|<!--->|<!--[\\s\\S]*?-->";
const PROCESSINGINSTRUCTION = "[<][?][\\s\\S]*?[?][>]";
const DECLARATION = "<![A-Za-z]+[^>]*>";
const CDATA = "<!\\[CDATA\\[[\\s\\S]*?\\]\\]>";
const reHtmlTag = new RegExp("^(?:" + OPENTAG + "|" + CLOSETAG + "|" + HTMLCOMMENT + "|" + PROCESSINGINSTRUCTION + "|" + DECLARATION + "|" + CDATA + ")", "i");
const reLinkTitle = /^(?:"(?:\\[\s\S]|[^"\\\x00])*"|'(?:\\[\s\S]|[^'\\\x00])*'|\((?:\\[\s\S]|[^()\\\x00])*\))/;
const reLinkDestinationBraces = /^<(?:[^<>\n\\\x00]|\\.)*>/;
const reEmailAutolink = /^<([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)>/;
const reAutolink = /^<[A-Za-z][A-Za-z0-9.+-]{1,31}:[^<>\x00-\x20]*>/i;
const reSpnl = /^ *(?:\n *)?/;
const reWhitespaceChar = /^[ \t\n\x0b\x0c\x0d]/;
const reFinalSpace = / *$/;
const reInitialSpace = /^ */;
const reSpaceAtEndOfLine = /^ *(?:\n|$)/;
const reLinkLabel = /^\[(?:[^\\[\]]|\\[\s\S]){0,1000}\]/;
const reMainNormal = /^[^\n`[\]\\!<&*_~$]+/;
const reMainSmart = /^[^\n`[\]\\!<&*_~$'".-]+/;
const reFootnoteRef = /^\[\^([^\]\s]+)\]/;
// GFM autolink literal candidates (www. / http:// / https://), checked at word starts.
const reAutolinkStart = /(?:https?|www)/gi;
const reEmailLiteral = /[a-zA-Z0-9.+_-]+@[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+/g;

export function parseInlines(source: string, ctx: InlineContext): MdNode[] {
  return new InlineParser(source, ctx).parse();
}

class InlineParser {
  subject: string;
  pos = 0;
  delimiters: Delim | null = null;
  brackets: Bracket | null = null;
  ctx: InlineContext;
  root = new INode("root");
  constructor(subject: string, ctx: InlineContext) {
    this.subject = subject;
    this.ctx = ctx;
  }

  parse(): MdNode[] {
    while (this.parseInline(this.root));
    this.processEmphasis(null);
    return toMd(this.root, this.ctx);
  }

  peek(): string {
    return this.pos < this.subject.length ? this.subject[this.pos] : "";
  }
  match(re: RegExp): string | null {
    const m = re.exec(this.subject.slice(this.pos));
    if (m === null) return null;
    this.pos += m.index + m[0].length;
    return m[0];
  }
  spnl() {
    this.match(reSpnl);
    return true;
  }

  parseInline(block: INode): boolean {
    const c = this.peek();
    if (c === "") return false;
    let res = false;
    switch (c) {
      case "\n":
        res = this.parseNewline(block);
        break;
      case "\\":
        res = this.parseBackslash(block);
        break;
      case "`":
        res = this.parseBackticks(block);
        break;
      case "*":
      case "_":
      case "~":
        res = this.handleDelim(c, block);
        break;
      case "'":
      case '"':
        res = this.ctx.smart && this.handleDelim(c, block);
        break;
      case "[":
        res = this.parseFootnoteRef(block) || this.parseOpenBracket(block);
        break;
      case "!":
        res = this.parseBang(block);
        break;
      case "]":
        res = this.parseCloseBracket(block);
        break;
      case "<":
        res = this.parseAutolink(block) || this.parseHtmlTag(block);
        break;
      case "&":
        res = this.parseEntity(block);
        break;
      case "$":
        res = this.parseMath(block);
        break;
      default:
        res = this.parseString(block);
    }
    if (!res) {
      this.pos += 1;
      block.append(new INode("text", c));
    }
    return true;
  }

  parseNewline(block: INode) {
    this.pos += 1;
    const lastc = block.last;
    if (lastc && lastc.type === "text" && lastc.literal.endsWith(" ")) {
      const m = /( +)$/.exec(lastc.literal)!;
      const hard = m[1].length >= 2;
      lastc.literal = lastc.literal.replace(reFinalSpace, "");
      if (hard) {
        const br = new INode("break");
        br.extra.style = { break: "spaces" };
        block.append(br);
      } else block.append(new INode("softbreak"));
    } else block.append(new INode("softbreak"));
    this.match(reInitialSpace);
    return true;
  }

  parseBackslash(block: INode) {
    const subj = this.subject;
    this.pos += 1;
    const c = this.peek();
    if (c === "\n") {
      this.pos += 1;
      const br = new INode("break");
      br.extra.style = { break: "backslash" };
      block.append(br);
    } else if (reEscapable.test(c)) {
      this.pos += 1;
      block.append(new INode("text", c));
    } else {
      block.append(new INode("text", "\\"));
    }
    void subj;
    return true;
  }

  parseBackticks(block: INode) {
    const ticks = this.match(/^`+/);
    if (ticks === null) return false;
    const after = this.pos;
    let matched: string | null;
    const re = /`+/;
    while ((matched = this.match(re)) !== null) {
      if (matched === ticks) {
        let contents = this.subject.slice(after, this.pos - ticks.length).replace(/\n/g, " ");
        if (contents.length > 0 && /[^ ]/.test(contents) && contents[0] === " " && contents[contents.length - 1] === " ") {
          contents = contents.slice(1, -1);
        }
        const node = new INode("inlineCode", contents);
        node.extra.style = { ticks: ticks.length };
        block.append(node);
        return true;
      }
    }
    this.pos = after;
    block.append(new INode("text", ticks));
    return true;
  }

  parseMath(block: INode) {
    // Inline math is `$$…$$` only (single dollars are literal text: prose mentions money).
    if (!this.subject.startsWith("$$", this.pos)) return false;
    const start = this.pos + 2;
    const end = this.subject.indexOf("$$", start);
    if (end === -1 || end === start) return false;
    const node = new INode("inlineMath", this.subject.slice(start, end));
    block.append(node);
    this.pos = end + 2;
    return true;
  }

  scanDelims(cc: string) {
    let numdelims = 0;
    const startpos = this.pos;
    if (cc === "'" || cc === '"') {
      numdelims++;
      this.pos++;
    } else {
      while (this.peek() === cc) {
        numdelims++;
        this.pos++;
      }
    }
    if (numdelims === 0) return null;
    const before = startpos === 0 ? "\n" : prevCodePoint(this.subject, startpos);
    const after = this.pos >= this.subject.length ? "\n" : String.fromCodePoint(this.subject.codePointAt(this.pos)!);
    const afterWs = reUnicodeWhitespace.test(after);
    const afterP = rePunctuation.test(after);
    const beforeWs = reUnicodeWhitespace.test(before);
    const beforeP = rePunctuation.test(before);
    const left = !afterWs && (!afterP || beforeWs || beforeP);
    const right = !beforeWs && (!beforeP || afterWs || afterP);
    let canOpen: boolean, canClose: boolean;
    if (cc === "_") {
      canOpen = left && (!right || beforeP);
      canClose = right && (!left || afterP);
    } else if (cc === "'" || cc === '"') {
      canOpen = left && !right;
      canClose = right;
    } else {
      canOpen = left;
      canClose = right;
    }
    this.pos = startpos;
    return { numdelims, canOpen, canClose };
  }

  handleDelim(cc: string, block: INode) {
    const res = this.scanDelims(cc);
    if (!res) return false;
    const start = this.pos;
    this.pos += res.numdelims;
    let contents = this.subject.slice(start, this.pos);
    if (cc === "'") contents = "’";
    else if (cc === '"') contents = "“";
    const node = new INode("text", contents);
    block.append(node);
    // GFM: a run of three or more tildes is never strikethrough.
    const eligible = cc !== "~" || res.numdelims <= 2;
    if ((res.canOpen || res.canClose) && eligible) {
      this.delimiters = {
        cc,
        numdelims: res.numdelims,
        origdelims: res.numdelims,
        node,
        previous: this.delimiters,
        next: null,
        canOpen: res.canOpen,
        canClose: res.canClose,
      };
      if (this.delimiters.previous) this.delimiters.previous.next = this.delimiters;
    }
    return true;
  }

  removeDelimiter(d: Delim) {
    if (d.previous) d.previous.next = d.next;
    if (d.next) d.next.previous = d.previous;
    else this.delimiters = d.previous;
  }

  processEmphasis(stackBottom: Delim | null) {
    const openersBottom: Record<string, Delim | null> = {};
    let closer = this.delimiters;
    while (closer !== null && closer.previous !== stackBottom) closer = closer.previous;
    while (closer !== null) {
      const cc = closer.cc;
      if (!closer.canClose) {
        closer = closer.next;
        continue;
      }
      let key: string;
      if (cc === "'" || cc === '"') key = cc;
      else if (cc === "~") key = "~" + closer.origdelims;
      else key = cc + (closer.canOpen ? "o" : "c") + (closer.origdelims % 3);
      let opener = closer.previous;
      let found = false;
      const bottom = key in openersBottom ? openersBottom[key] : stackBottom;
      while (opener !== null && opener !== stackBottom && opener !== bottom) {
        const odd =
          cc !== "~" &&
          (closer.canOpen || opener.canClose) &&
          closer.origdelims % 3 !== 0 &&
          (opener.origdelims + closer.origdelims) % 3 === 0;
        const sameLen = cc !== "~" || opener.numdelims === closer.numdelims;
        if (opener.cc === cc && opener.canOpen && !odd && sameLen) {
          found = true;
          break;
        }
        opener = opener.previous;
      }
      const oldCloser = closer;
      if (cc === "*" || cc === "_" || cc === "~") {
        if (!found || !opener) {
          closer = closer.next;
        } else {
          const use = cc === "~" ? closer.numdelims : closer.numdelims >= 2 && opener.numdelims >= 2 ? 2 : 1;
          const oi = opener.node;
          const ci = closer.node;
          opener.numdelims -= use;
          closer.numdelims -= use;
          oi.literal = oi.literal.slice(0, oi.literal.length - use);
          ci.literal = ci.literal.slice(0, ci.literal.length - use);
          const el = new INode(cc === "~" ? "delete" : use === 1 ? "emphasis" : "strong");
          el.extra.style = { marker: cc };
          let tmp = oi.next;
          while (tmp && tmp !== ci) {
            const next = tmp.next;
            el.append(tmp);
            tmp = next;
          }
          oi.insertAfter(el);
          // remove delimiters between opener and closer
          if (closer.previous !== opener) {
            opener.next = closer;
            closer.previous = opener;
          }
          if (opener.numdelims === 0) {
            oi.unlink();
            this.removeDelimiter(opener);
          }
          if (closer.numdelims === 0) {
            ci.unlink();
            const tempstack = closer.next;
            this.removeDelimiter(closer);
            closer = tempstack;
          }
        }
      } else if (cc === "'") {
        closer.node.literal = "’";
        if (found && opener) opener.node.literal = "‘";
        closer = closer.next;
      } else if (cc === '"') {
        closer.node.literal = "”";
        if (found && opener) opener.node.literal = "“";
        closer = closer.next;
      }
      if (!found) {
        openersBottom[key] = oldCloser.previous;
        if (!oldCloser.canOpen) this.removeDelimiter(oldCloser);
      }
    }
    while (this.delimiters !== null && this.delimiters !== stackBottom) this.removeDelimiter(this.delimiters);
  }

  parseFootnoteRef(block: INode) {
    const m = reFootnoteRef.exec(this.subject.slice(this.pos));
    if (!m) return false;
    const id = normalizeLabel(m[1]);
    if (!this.ctx.footnotes.has(id)) return false;
    const node = new INode("footnoteReference");
    node.extra.identifier = id;
    node.extra.label = m[1];
    block.append(node);
    this.pos += m[0].length;
    return true;
  }

  addBracket(node: INode, index: number, image: boolean) {
    if (this.brackets !== null) this.brackets.bracketAfter = true;
    this.brackets = { node, previous: this.brackets, previousDelimiter: this.delimiters, index, image, active: true, bracketAfter: false };
  }
  removeBracket() {
    this.brackets = this.brackets!.previous;
  }

  parseOpenBracket(block: INode) {
    const start = this.pos;
    this.pos += 1;
    const node = new INode("text", "[");
    block.append(node);
    this.addBracket(node, start, false);
    return true;
  }

  parseBang(block: INode) {
    const start = this.pos;
    this.pos += 1;
    if (this.peek() === "[") {
      this.pos += 1;
      const node = new INode("text", "![");
      block.append(node);
      this.addBracket(node, start + 1, true);
    } else {
      block.append(new INode("text", "!"));
    }
    return true;
  }

  parseLinkLabel(): number {
    const m = this.match(reLinkLabel);
    return m === null ? 0 : m.length;
  }

  parseLinkDestination(): string | null {
    let res = this.match(reLinkDestinationBraces);
    if (res === null) {
      if (this.peek() === "<") return null;
      const save = this.pos;
      let open = 0;
      let c: string;
      while ((c = this.peek()) !== "") {
        if (c === "\\" && reEscapable.test(this.subject.charAt(this.pos + 1))) {
          this.pos += 2;
        } else if (c === "(") {
          this.pos += 1;
          open += 1;
        } else if (c === ")") {
          if (open < 1) break;
          this.pos += 1;
          open -= 1;
        } else if (reWhitespaceChar.test(c) || /[\x00-\x1f\x7f]/.test(c)) {
          break;
        } else this.pos += 1;
      }
      if (this.pos === save && c !== ")") return null;
      if (open !== 0) return null;
      res = this.subject.slice(save, this.pos);
      this.lastDestAngle = false;
      return unescapeString(res);
    }
    this.lastDestAngle = true;
    return unescapeString(res.slice(1, -1));
  }
  lastDestAngle = false;

  parseLinkTitle(): string | null {
    const t = this.match(reLinkTitle);
    if (t === null) return null;
    this.lastTitleQuote = t[0];
    return unescapeString(t.slice(1, -1));
  }
  lastTitleQuote = '"';

  parseCloseBracket(block: INode) {
    this.pos += 1;
    const startpos = this.pos;
    const opener = this.brackets;
    if (opener === null) {
      block.append(new INode("text", "]"));
      return true;
    }
    if (!opener.active) {
      block.append(new INode("text", "]"));
      this.removeBracket();
      return true;
    }
    const isImage = opener.image;
    const save = this.pos;
    let dest: string | null = null;
    let title: string | null = null;
    let matched = false;
    let refType: MdNode["referenceType"] | undefined;
    let refLabel: string | undefined;
    let destAngle = false;
    let titleQuote: string | undefined;
    if (this.peek() === "(") {
      this.pos++;
      if (this.spnl() && (dest = this.parseLinkDestination()) !== null) {
        destAngle = this.lastDestAngle;
        this.spnl();
        if (reWhitespaceChar.test(this.subject.charAt(this.pos - 1))) {
          title = this.parseLinkTitle();
          if (title !== null) titleQuote = this.lastTitleQuote;
        }
        this.spnl();
        if (this.peek() === ")") {
          this.pos += 1;
          matched = true;
        } else {
          this.pos = save;
          title = null;
        }
      } else this.pos = save;
    }
    if (!matched) {
      const before = this.pos;
      const n = this.parseLinkLabel();
      let reflabel: string | undefined;
      if (n > 2) {
        reflabel = this.subject.slice(before, before + n);
        refType = "full";
      } else if (!opener.bracketAfter) {
        reflabel = this.subject.slice(opener.index, startpos);
        refType = n === 2 ? "collapsed" : "shortcut";
      }
      if (n === 0) this.pos = save;
      if (reflabel) {
        const def = this.ctx.refs.get(normalizeLabel(reflabel.slice(1, -1)));
        if (def) {
          dest = def.url;
          title = def.title;
          matched = true;
          refLabel = reflabel.slice(1, -1);
        }
      }
    }
    if (matched) {
      const node = new INode(isImage ? "image" : "link");
      node.extra.url = dest ?? "";
      node.extra.title = title;
      if (refLabel !== undefined) {
        node.extra.referenceType = refType;
        node.extra.label = refLabel;
        node.extra.identifier = normalizeLabel(refLabel);
      } else {
        node.extra.style = { angle: destAngle || undefined, titleQuote };
      }
      let tmp = opener.node.next;
      while (tmp) {
        const next = tmp.next;
        node.append(tmp);
        tmp = next;
      }
      block.append(node);
      this.processEmphasis(opener.previousDelimiter);
      this.removeBracket();
      opener.node.unlink();
      if (!isImage) {
        let o = this.brackets;
        while (o !== null) {
          if (!o.image) o.active = false;
          o = o.previous;
        }
      }
      return true;
    }
    this.removeBracket();
    this.pos = startpos;
    block.append(new INode("text", "]"));
    return true;
  }

  parseAutolink(block: INode) {
    let m: string | null;
    if ((m = this.match(reEmailAutolink))) {
      const addr = m.slice(1, -1);
      const node = new INode("link");
      node.extra.url = "mailto:" + addr;
      node.extra.title = null;
      node.extra.style = { autolink: "angle" };
      node.append(new INode("text", addr));
      block.append(node);
      return true;
    }
    if ((m = this.match(reAutolink))) {
      const url = m.slice(1, -1);
      const node = new INode("link");
      node.extra.url = url;
      node.extra.title = null;
      node.extra.style = { autolink: "angle" };
      node.append(new INode("text", url));
      block.append(node);
      return true;
    }
    return false;
  }

  parseHtmlTag(block: INode) {
    const m = this.match(reHtmlTag);
    if (m === null) return false;
    block.append(new INode("html", m));
    return true;
  }

  parseEntity(block: INode) {
    const m = this.match(reEntityHere);
    if (!m) return false;
    const decoded = decodeEntity(m);
    const node = new INode("text", decoded);
    if (decoded !== m) node.extra.style = { entity: m };
    block.append(node);
    return true;
  }

  parseString(block: INode) {
    const re = this.ctx.smart ? reMainSmart : reMainNormal;
    let m = re.exec(this.subject.slice(this.pos));
    if (!m) {
      if (this.ctx.smart) {
        const c = this.peek();
        if (c === "." || c === "-") m = /^(?:\.+|-+)/.exec(this.subject.slice(this.pos));
      }
      if (!m) return false;
    }
    let run = m[0];
    // GFM autolink literals (www., http://, https://) and email literals inside this run?
    if (this.ctx.autolinkLiterals === false) {
      this.pos += run.length;
      this.pushText(block, run);
      return true;
    }
    reAutolinkStart.lastIndex = 0;
    let am: RegExpExecArray | null;
    while ((am = reAutolinkStart.exec(run))) {
      const abs = this.pos + am.index;
      const prev = abs === 0 ? "" : this.subject[abs - 1];
      if (prev && !/[\s*_~(]/.test(prev)) continue;
      const lit = matchAutolinkLiteral(this.subject, abs);
      if (lit) {
        if (am.index > 0) this.pushText(block, run.slice(0, am.index));
        const node = new INode("link");
        node.extra.url = lit.url;
        node.extra.title = null;
        node.extra.style = { autolink: "literal" };
        node.append(new INode("text", lit.text));
        block.append(node);
        this.pos = abs + lit.text.length;
        return true;
      }
    }
    if (run.includes("@")) {
      reEmailLiteral.lastIndex = 0;
      let em: RegExpExecArray | null;
      while ((em = reEmailLiteral.exec(this.subject.slice(this.pos, this.pos + run.length + 256)))) {
        if (em.index >= run.length) break;
        let text = em[0];
        const abs = this.pos + em.index;
        const prev = abs === 0 ? "" : this.subject[abs - 1];
        if (prev && /[a-zA-Z0-9.+_-]/.test(prev)) continue;
        while (text.endsWith(".")) text = text.slice(0, -1);
        if (/[-_]$/.test(text) || !text.includes("@") || !/\.[^@]*$/.test(text.slice(text.indexOf("@")))) continue;
        if (em.index > 0) this.pushText(block, run.slice(0, em.index));
        const node = new INode("link");
        node.extra.url = "mailto:" + text;
        node.extra.title = null;
        node.extra.style = { autolink: "literal" };
        node.append(new INode("text", text));
        block.append(node);
        this.pos = abs + text.length;
        return true;
      }
    }
    // Leading whitespace of a GFM literal that started in a previous run is handled above.
    if (this.ctx.smart && /^[.-]/.test(run)) {
      run = run.replace(/\.\.\./g, "…").replace(/--+/g, smartDash);
      this.pos += m[0].length;
      block.append(new INode("text", run));
      return true;
    }
    this.pos += run.length;
    this.pushText(block, run);
    return true;
  }

  pushText(block: INode, s: string) {
    block.append(new INode("text", s));
  }
}

function smartDash(chars: string): string {
  let en = 0;
  let em = 0;
  if (chars.length % 3 === 0) em = chars.length / 3;
  else if (chars.length % 2 === 0) en = chars.length / 2;
  else if (chars.length % 3 === 2) {
    en = 1;
    em = (chars.length - 2) / 3;
  } else {
    en = 2;
    em = (chars.length - 4) / 3;
  }
  return "—".repeat(em) + "–".repeat(en);
}

function prevCodePoint(s: string, pos: number): string {
  const c = s.charCodeAt(pos - 1);
  if (c >= 0xdc00 && c <= 0xdfff && pos >= 2) return s.slice(pos - 2, pos);
  return s[pos - 1];
}

/** GFM extended autolink: www.example.com/path, http(s)://… with trailing-punctuation rules. */
export function matchAutolinkLiteral(s: string, at: number): { text: string; url: string } | null {
  const rest = s.slice(at);
  const m = /^(?:https?:\/\/|www\.)/i.exec(rest);
  if (!m) return null;
  const isWww = m[0].toLowerCase() === "www.";
  const domainStart = isWww ? 0 : m[0].length;
  const dm = /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*/.exec(rest.slice(domainStart));
  if (!dm) return null;
  const domain = (isWww ? "" : "") + dm[0];
  const segments = domain.split(".");
  if (!isWww && segments.length < 2) return null;
  if (segments.slice(-2).some((seg) => seg.includes("_"))) return null;
  let end = domainStart + dm[0].length;
  const pm = /^[^\s<]*/.exec(rest.slice(end));
  if (pm) end += pm[0].length;
  let text = rest.slice(0, end);
  // trailing punctuation
  for (;;) {
    const last = text[text.length - 1];
    if (/[?!.,:*_~]/.test(last)) {
      text = text.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (text.match(/\(/g) ?? []).length;
      const closes = (text.match(/\)/g) ?? []).length;
      if (closes > opens) {
        text = text.slice(0, -1);
        continue;
      }
    }
    if (last === ";") {
      const em = /&[a-zA-Z0-9]+;$/.exec(text);
      if (em) {
        text = text.slice(0, em.index);
        continue;
      }
    }
    break;
  }
  if (text.length <= (isWww ? 4 : m[0].length)) return null;
  return { text, url: isWww ? "http://" + text : text };
}

function toMd(root: INode, ctx: InlineContext): MdNode[] {
  const out: MdNode[] = [];
  for (let n = root.first; n; n = n.next) {
    let node: MdNode;
    switch (n.type) {
      case "text":
        if (!n.literal) continue;
        node = { type: "text", value: n.literal };
        if (n.extra.style) node.style = n.extra.style;
        break;
      case "softbreak":
        node = { type: "text", value: "\n" };
        break;
      case "break":
        node = { type: "break", style: n.extra.style };
        break;
      case "inlineCode":
      case "inlineMath":
      case "html":
        node = { type: n.type, value: n.literal };
        if (n.extra.style) node.style = n.extra.style;
        break;
      case "image": {
        const children = toMd(n, ctx);
        node = { type: "image", url: n.extra.url, title: n.extra.title ?? null, alt: children.map(plain).join("") };
        if (n.extra.referenceType) {
          node.type = "imageReference";
          node.referenceType = n.extra.referenceType;
          node.label = n.extra.label;
          node.identifier = n.extra.identifier;
        }
        if (n.extra.style) node.style = n.extra.style;
        node.altChildren = children;
        break;
      }
      case "link":
        // GFM: no autolink literals inside link text (links cannot contain links).
        node = { type: "link", url: n.extra.url, title: n.extra.title ?? null, children: unwrapLiterals(toMd(n, ctx)) };
        if (n.extra.referenceType) {
          node.type = "linkReference";
          node.referenceType = n.extra.referenceType;
          node.label = n.extra.label;
          node.identifier = n.extra.identifier;
        }
        if (n.extra.style) node.style = n.extra.style;
        break;
      case "footnoteReference":
        node = { type: "footnoteReference", identifier: n.extra.identifier, label: n.extra.label };
        break;
      default:
        node = { type: n.type, children: toMd(n, ctx) };
        if (n.extra.style) node.style = n.extra.style;
    }
    const prev = out[out.length - 1];
    if (node.type === "text" && prev && prev.type === "text" && !prev.style?.entity && !node.style?.entity) {
      prev.value += node.value!;
      if (prev.style && !Object.keys(prev.style).length) delete prev.style;
    } else out.push(node);
  }
  return out;
}

function unwrapLiterals(nodes: MdNode[]): MdNode[] {
  const out: MdNode[] = [];
  for (const c of nodes) {
    const items = c.type === "link" && c.style?.autolink === "literal" ? c.children ?? [] : [c];
    for (const it of items) {
      const prev = out[out.length - 1];
      if (it.type === "text" && prev?.type === "text" && !prev.style && !it.style) prev.value += it.value!;
      else out.push(it);
    }
  }
  return out;
}

function plain(n: MdNode): string {
  if (n.type === "text" || n.type === "inlineCode" || n.type === "inlineMath") return n.value ?? "";
  if (n.type === "image" || n.type === "imageReference") return n.alt ?? "";
  if (n.type === "break") return "\n";
  if (n.type === "html") return "";
  return (n.children ?? []).map(plain).join("");
}

declare module "./ast.ts" {
  interface MdNode {
    altChildren?: MdNode[];
  }
}
