/**
 * Evolved from the Phase A prototype (studio/prototypes/editors/src/shared/source.ts): adds
 * frontmatter highlighting, an optional line-number gutter and Markdown shortcuts.
 *
 * Source mode without CodeMirror: a native <textarea> with a syntax-highlighting overlay behind it.
 *
 * - The textarea owns input, selection, IME, spellcheck, autocorrect, mobile keyboards and
 *   accessibility; it is transparent text over a <div> of highlighted lines that wraps the same way.
 * - Highlighting is line-based with a tiny state (inside a code/math fence or not). Lines are
 *   cached by (state, text) and only changed line elements are touched on each input.
 * - Undo: our own snapshot stack (native textarea undo is lost whenever we set .value). When the
 *   stack is exhausted, undo falls through to `fallbackUndo` (the rich editor's history), so one
 *   undo history spans rich -> source -> rich.
 */
export interface SourceOptions {
  lineNumbers?: boolean;
  label?: string;
  onInput?: (value: string) => void;
  fallbackUndo?: () => string | null;
  fallbackRedo?: () => string | null;
}

type LineState = "" | "fm-start" | "fm" | `fence:${string}`;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

function inline(s: string): string {
  // Order matters: code spans first so their content is not decorated further.
  const parts: string[] = [];
  let rest = s;
  const re = /(`+)([\s\S]*?[^`])\1(?!`)|(\$\$)(.+?)\$\$|(!?\[)([^\]]*)\]\(([^)\s]*)(?:\s+"[^"]*")?\)|(\*\*|__)(?=\S)(.+?)(?<=\S)\8|(\*|_)(?=\S)(.+?)(?<=\S)\10|(~~)(.+?)~~|(<\/?[A-Za-z][^>]*>)|(\[\^[^\]]+\])/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest))) {
    parts.push(esc(rest.slice(last, m.index)));
    const t = m[0];
    let cls = "";
    if (m[1]) cls = "code";
    else if (m[3]) cls = "math";
    else if (m[5]) cls = m[5] === "![" ? "image" : "link";
    else if (m[8]) cls = "strong";
    else if (m[10]) cls = "em";
    else if (m[12]) cls = "strike";
    else if (m[14]) cls = "html";
    else if (m[15]) cls = "fnref";
    parts.push(`<span class="hl-${cls}">${esc(t)}</span>`);
    last = m.index + t.length;
  }
  parts.push(esc(rest.slice(last)));
  rest = parts.join("");
  return rest;
}

/** Highlight one line; returns [html, stateAfter]. */
export function highlightLine(line: string, state: LineState): [string, LineState] {
  if (state === "fm-start") {
    if (line === "---") return [`<span class="hl-fm-fence">${esc(line)}</span>`, "fm"];
    state = "";
  } else if (state === "fm") {
    if (line === "---") return [`<span class="hl-fm-fence">${esc(line)}</span>`, ""];
    const m = /^(\s*-?\s*)([A-Za-z_][\w-]*)(:)(.*)$/.exec(line);
    if (m) return [`${esc(m[1])}<span class="hl-fm-key">${esc(m[2])}</span><span class="hl-mark">${m[3]}</span><span class="hl-fm-value">${esc(m[4])}</span>`, "fm"];
    if (/^\s*#/.test(line)) return [`<span class="hl-fm-comment">${esc(line)}</span>`, "fm"];
    return [`<span class="hl-fm-value">${esc(line)}</span>`, "fm"];
  }
  if (state.startsWith("fence:")) {
    const fence = state.slice(6);
    const close = new RegExp(`^ {0,3}${fence[0] === "$" ? "\\$\\$" : fence[0] === "`" ? "`{" + fence.length + ",}" : "~{" + fence.length + ",}"}\\s*$`);
    if (close.test(line)) return [`<span class="hl-fence">${esc(line)}</span>`, ""];
    return [`<span class="hl-codeline">${esc(line)}</span>`, state];
  }
  let m: RegExpExecArray | null;
  if ((m = /^ {0,3}(`{3,}|~{3,})/.exec(line))) return [`<span class="hl-fence">${esc(line)}</span>`, `fence:${m[1]}`];
  if (/^ {0,3}\$\$\s*$/.test(line)) return [`<span class="hl-fence">${esc(line)}</span>`, "fence:$$"];
  if ((m = /^( {0,3}#{1,6})(\s.*|$)/.exec(line))) return [`<span class="hl-heading"><span class="hl-mark">${esc(m[1])}</span>${inline(m[2])}</span>`, ""];
  if (/^ {0,3}:{2,}/.test(line)) return [`<span class="hl-directive">${esc(line)}</span>`, ""];
  if (/^ {0,3}([-*_])( *\1){2,} *$/.test(line)) return [`<span class="hl-hr">${esc(line)}</span>`, ""];
  if (/^\s*\|.*\|\s*$/.test(line)) return [`<span class="hl-table">${inline(line)}</span>`, ""];
  if (/^ {0,3}\[[^\]]+\]:\s/.test(line)) return [`<span class="hl-def">${esc(line)}</span>`, ""];
  if ((m = /^(\s*(?:>\s?)+)(.*)$/.exec(line))) return [`<span class="hl-quote"><span class="hl-mark">${esc(m[1])}</span>${inline(m[2])}</span>`, ""];
  if ((m = /^(\s*(?:[-+*]|\d{1,9}[.)])\s(?:\[[ xX]\]\s)?)(.*)$/.exec(line))) return [`<span class="hl-mark">${esc(m[1])}</span>${inline(m[2])}`, ""];
  if (/^ {0,3}<\/?[A-Za-z!]/.test(line)) return [`<span class="hl-html">${esc(line)}</span>`, ""];
  return [inline(line), ""];
}

export class SourceEditor {
  root: HTMLElement;
  textarea: HTMLTextAreaElement;
  overlay: HTMLElement;
  private lineEls: HTMLElement[] = [];
  private lineKeys: string[] = [];
  private undoStack: Array<{ value: string; sel: number }> = [];
  private redoStack: Array<{ value: string; sel: number }> = [];
  private lastSnapshot = 0;
  private raf = 0;
  private cache = new Map<string, [string, LineState]>();

  constructor(mount: HTMLElement, value: string, public opts: SourceOptions = {}) {
    this.root = document.createElement("div");
    this.root.className = "src-editor" + (opts.lineNumbers ? " src-editor--numbers" : "");
    this.overlay = document.createElement("div");
    this.overlay.className = "src-editor__overlay";
    this.overlay.setAttribute("aria-hidden", "true");
    this.textarea = document.createElement("textarea");
    this.textarea.className = "src-editor__input";
    this.textarea.spellcheck = true;
    this.textarea.setAttribute("aria-label", opts.label ?? "Markdown source");
    this.textarea.setAttribute("autocapitalize", "sentences");
    this.root.append(this.overlay, this.textarea);
    mount.append(this.root);
    this.textarea.value = value;
    this.paint();
    this.textarea.addEventListener("beforeinput", () => this.snapshot(false));
    this.textarea.addEventListener("input", () => {
      this.redoStack = [];
      this.schedulePaint();
      this.opts.onInput?.(this.textarea.value);
    });
    this.textarea.addEventListener("keydown", (e) => this.onKey(e));
    this.textarea.addEventListener("scroll", () => (this.overlay.style.transform = `translateY(${-this.textarea.scrollTop}px)`));
    // Keep the overlay's width identical to the textarea's text box so both wrap lines at the
    // same points, and refit the height whenever the width (wrapping), the font scale or
    // visibility changes (the overlay's height follows all three).
    const sync = () => {
      this.overlay.style.width = `${this.textarea.clientWidth}px`;
      this.fit();
    };
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(sync);
      ro.observe(this.root);
      ro.observe(this.overlay);
    }
    sync();
  }

  /**
   * Grow the textarea to its content. It never scrolls itself (a fixed-height, overflow-hidden
   * textarea swallowed the text past the first screen while the wheel scrolled the page): the
   * editor's page scroller moves through the whole document, as in rich mode.
   */
  private fit() {
    const t = this.textarea;
    if (!t.isConnected || t.offsetParent === null) return;
    // Hold the root's height while measuring so the page scroller does not clamp and jump.
    this.root.style.minHeight = `${this.root.offsetHeight}px`;
    t.style.height = "auto";
    t.style.height = `${t.scrollHeight}px`;
    this.root.style.minHeight = "";
    if (t.scrollTop) t.scrollTop = 0;
  }

  get value() {
    return this.textarea.value;
  }
  /** Load text (e.g. on entering source mode). Earlier history lives in the rich editor. */
  set value(v: string) {
    this.undoStack = [];
    this.redoStack = [];
    if (v === this.textarea.value) return;
    this.textarea.value = v;
    this.paint();
  }

  private snapshot(force: boolean) {
    const now = Date.now();
    // group keystrokes typed within 1 s into one undo step
    if (!force && now - this.lastSnapshot < 1000 && this.undoStack.length) return;
    this.lastSnapshot = now;
    this.undoStack.push({ value: this.textarea.value, sel: this.textarea.selectionStart });
    if (this.undoStack.length > 500) this.undoStack.shift();
  }

  private restore(s: { value: string; sel: number }) {
    this.textarea.value = s.value;
    this.textarea.setSelectionRange(s.sel, s.sel);
    this.paint();
    this.opts.onInput?.(s.value);
  }

  undo(): boolean {
    const cur = { value: this.textarea.value, sel: this.textarea.selectionStart };
    const prev = this.undoStack.pop();
    if (prev) {
      this.redoStack.push(cur);
      this.restore(prev);
      this.lastSnapshot = 0;
      return true;
    }
    const fb = this.opts.fallbackUndo?.();
    if (fb == null) return false;
    this.redoStack.push(cur);
    this.restore({ value: fb, sel: Math.min(cur.sel, fb.length) });
    return true;
  }

  redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) {
      const fb = this.opts.fallbackRedo?.();
      if (fb == null) return false;
      this.restore({ value: fb, sel: this.textarea.selectionStart });
      return true;
    }
    this.undoStack.push({ value: this.textarea.value, sel: this.textarea.selectionStart });
    this.restore(next);
    return true;
  }

  private onKey(e: KeyboardEvent) {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      e.shiftKey ? this.redo() : this.undo();
    } else if (mod && e.key.toLowerCase() === "y") {
      e.preventDefault();
      this.redo();
    } else if (mod && !e.shiftKey && (e.key.toLowerCase() === "b" || e.key.toLowerCase() === "i")) {
      e.preventDefault();
      this.wrap(e.key.toLowerCase() === "b" ? "**" : "*");
    } else if (e.key === "Tab" && !mod) {
      // Indent rather than leaving the field: Markdown needs it. Escape then Tab leaves (a11y).
      if (this.escaped) return;
      e.preventDefault();
      this.snapshot(true);
      document.execCommand?.("insertText", false, "  ") || this.insert("  ");
    } else if (e.key === "Escape") {
      this.escaped = true;
      return;
    }
    this.escaped = false;
  }
  private escaped = false;

  private insert(text: string) {
    const t = this.textarea;
    const { selectionStart: a, selectionEnd: b } = t;
    t.setRangeText(text, a, b, "end");
    t.dispatchEvent(new Event("input"));
  }

  private schedulePaint() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.paint();
    });
  }

  /** Re-highlight; only line elements whose (state, text) changed are rewritten. */
  paint() {
    const lines = this.textarea.value.split("\n");
    let state: LineState = "fm-start";
    for (let i = 0; i < lines.length; i++) {
      const key = state + "\u0000" + lines[i];
      let hit = this.cache.get(key);
      if (!hit) {
        hit = highlightLine(lines[i], state);
        if (this.cache.size > 20000) this.cache.clear();
        this.cache.set(key, hit);
      }
      const html = hit[0];
      state = hit[1];
      let el = this.lineEls[i];
      if (!el) {
        el = document.createElement("div");
        el.className = "src-line";
        this.overlay.append(el);
        this.lineEls[i] = el;
        this.lineKeys[i] = "\u0001";
      }
      if (this.lineKeys[i] !== key) {
        el.innerHTML = html || "​";
        this.lineKeys[i] = key;
      }
    }
    for (let i = this.lineEls.length - 1; i >= lines.length; i--) this.lineEls[i].remove();
    this.lineEls.length = Math.min(this.lineEls.length, lines.length);
    this.lineKeys.length = this.lineEls.length;
    this.fit();
  }

  focus() {
    this.textarea.focus({ preventScroll: true });
  }
  setLineNumbers(on: boolean) {
    this.root.classList.toggle("src-editor--numbers", on);
  }
  /** Wrap the selection in a Markdown marker (Mod-B / Mod-I in source mode). */
  wrap(marker: string) {
    const t = this.textarea;
    const { selectionStart: a, selectionEnd: b, value } = t;
    this.snapshot(true);
    const inner = value.slice(a, b);
    t.setRangeText(marker + inner + marker, a, b, "select");
    t.setSelectionRange(a + marker.length, b + marker.length);
    t.dispatchEvent(new Event("input"));
  }
  destroy() {
    cancelAnimationFrame(this.raf);
    this.root.remove();
  }
}
