/**
 * Selection toolbar. On desktop it floats above a text selection; on narrow screens it docks
 * above the on-screen keyboard (visualViewport) whenever the editor has focus, and adds the
 * block-insert control. role="toolbar" with roving focus; Alt+F10 moves focus into it and Escape
 * returns to the text.
 */
import { Plugin, PluginKey, TextSelection, type EditorState } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { toggleMark, setBlockType, wrapIn, lift } from "prosemirror-commands";
import { undo, redo } from "prosemirror-history";
import type { MarkType } from "prosemirror-model";
import { schema } from "./schema.ts";
import { icon } from "../lib/icons.ts";

export const toolbarKey = new PluginKey("toolbar");

function markActive(state: EditorState, type: MarkType) {
  const { from, $from, to, empty } = state.selection;
  if (empty) return !!type.isInSet(state.storedMarks || $from.marks());
  return state.doc.rangeHasMark(from, to, type);
}
function blockIs(state: EditorState, name: string, depth?: number) {
  const p = state.selection.$from.parent;
  return p.type.name === name && (depth === undefined || p.attrs.depth === depth);
}
function inQuote(state: EditorState) {
  const $f = state.selection.$from;
  for (let d = $f.depth; d > 0; d--) if ($f.node(d).type === schema.nodes.blockquote) return true;
  return false;
}

interface Btn {
  id: string;
  label: string;
  keys?: string;
  icon: string;
  active?: (s: EditorState) => boolean;
  run: (v: EditorView) => void;
  mobileOnly?: boolean;
}

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const mod = isMac ? "⌘" : "Ctrl+";

export function selectionToolbar(opts: { host?: () => HTMLElement; onInsert?: (v: EditorView) => void } = {}) {
  let bar: HTMLElement | null = null;
  let linkMode = false;
  let docked = false;
  let focusInBar = false;

  const btns: Btn[] = [
    { id: "insert", label: "Insert block", icon: "plus", mobileOnly: true, run: (v) => opts.onInsert?.(v) },
    { id: "bold", label: "Bold", keys: `${mod}B`, icon: "bold", active: (s) => markActive(s, schema.marks.strong), run: (v) => toggleMark(schema.marks.strong)(v.state, v.dispatch) },
    { id: "italic", label: "Italic", keys: `${mod}I`, icon: "italic", active: (s) => markActive(s, schema.marks.em), run: (v) => toggleMark(schema.marks.em)(v.state, v.dispatch) },
    { id: "code", label: "Inline code", keys: `${mod}E`, icon: "codeInline", active: (s) => markActive(s, schema.marks.code), run: (v) => toggleMark(schema.marks.code)(v.state, v.dispatch) },
    { id: "strike", label: "Strikethrough", keys: `${mod}⇧X`, icon: "strike", active: (s) => markActive(s, schema.marks.strike), run: (v) => toggleMark(schema.marks.strike)(v.state, v.dispatch) },
    { id: "link", label: "Link", keys: `${mod}K`, icon: "link", active: (s) => markActive(s, schema.marks.link), run: (v) => showLink(v) },
    { id: "sep", label: "", icon: "", run: () => {} },
    { id: "h2", label: "Heading", icon: "heading", active: (s) => blockIs(s, "heading", 2), run: (v) => (blockIs(v.state, "heading", 2) ? setBlockType(schema.nodes.paragraph) : setBlockType(schema.nodes.heading, { depth: 2 }))(v.state, v.dispatch) },
    { id: "quote", label: "Quotation", icon: "quote", active: inQuote, run: (v) => (inQuote(v.state) ? lift : wrapIn(schema.nodes.blockquote))(v.state, v.dispatch) },
    { id: "undo", label: "Undo", icon: "undo", mobileOnly: true, run: (v) => undo(v.state, v.dispatch) },
    { id: "redo", label: "Redo", icon: "redo", mobileOnly: true, run: (v) => redo(v.state, v.dispatch) },
  ];

  function ensure(view: EditorView) {
    if (bar) return bar;
    bar = document.createElement("div");
    bar.className = "fmt float";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Format text");
    bar.addEventListener("mousedown", (e) => {
      if (!(e.target as Element).closest("input")) e.preventDefault();
    });
    bar.addEventListener("focusin", () => (focusInBar = true));
    bar.addEventListener("focusout", (e) => {
      if (!bar!.contains(e.relatedTarget as Node)) {
        focusInBar = false;
        if (linkMode && !view.hasFocus()) hideLink(view, false);
        update(view);
      }
    });
    bar.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (linkMode) hideLink(view, true);
        else view.focus();
        return;
      }
      const items = [...bar!.querySelectorAll<HTMLButtonElement>(".fmt__btn:not([hidden])")];
      const i = items.indexOf(document.activeElement as HTMLButtonElement);
      if (i < 0) return;
      const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (d || e.key === "Home" || e.key === "End") {
        e.preventDefault();
        const t = e.key === "Home" ? items[0] : e.key === "End" ? items[items.length - 1] : items[(i + d + items.length) % items.length];
        items.forEach((b) => (b.tabIndex = b === t ? 0 : -1));
        t.focus();
      }
    });
    for (const b of btns) {
      if (b.id === "sep") {
        const s = document.createElement("span");
        s.className = "fmt__sep";
        s.setAttribute("role", "separator");
        bar.append(s);
        continue;
      }
      const el = document.createElement("button");
      el.type = "button";
      el.className = `fmt__btn fmt__btn--${b.id}`;
      el.dataset.cmd = b.id;
      el.setAttribute("aria-label", b.label);
      el.title = b.keys ? `${b.label} (${b.keys})` : b.label;
      el.innerHTML = icon(b.icon);
      if (b.active) el.setAttribute("aria-pressed", "false");
      if (b.mobileOnly) el.dataset.mobile = "";
      el.addEventListener("click", () => {
        b.run(view);
        if (b.id !== "link" && b.id !== "insert") view.focus();
      });
      bar.append(el);
    }
    const link = document.createElement("div");
    link.className = "fmt__link";
    link.hidden = true;
    link.innerHTML = `<label class="visually-hidden" for="fmt-link-input">Link address</label><input id="fmt-link-input" class="fmt__input" type="url" inputmode="url" placeholder="Paste or type a link" autocomplete="off"/><button type="button" class="fmt__text" data-act="apply">Apply</button><button type="button" class="fmt__text" data-act="remove">Remove</button>`;
    bar.append(link);
    const input = link.querySelector("input")!;
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        applyLink(view, input.value);
      }
    });
    link.querySelector('[data-act="apply"]')!.addEventListener("click", () => applyLink(view, input.value));
    link.querySelector('[data-act="remove"]')!.addEventListener("click", () => applyLink(view, ""));
    (opts.host?.() ?? view.dom.parentElement ?? document.body).append(bar);
    return bar;
  }

  function showLink(view: EditorView) {
    const b = ensure(view);
    linkMode = true;
    b.classList.add("fmt--link");
    const link = b.querySelector<HTMLElement>(".fmt__link")!;
    link.hidden = false;
    const { from, to } = view.state.selection;
    let href = "";
    view.state.doc.nodesBetween(from, to, (n) => {
      const m = schema.marks.link.isInSet(n.marks);
      if (m) href = m.attrs.url;
    });
    const input = link.querySelector("input")!;
    input.value = href;
    input.focus();
    input.select();
  }
  function hideLink(view: EditorView, refocus: boolean) {
    linkMode = false;
    bar?.classList.remove("fmt--link");
    const link = bar?.querySelector<HTMLElement>(".fmt__link");
    if (link) link.hidden = true;
    if (refocus) view.focus();
  }
  function applyLink(view: EditorView, url: string) {
    const { from, to } = view.state.selection;
    let tr = view.state.tr.removeMark(from, to, schema.marks.link);
    if (url.trim()) tr = tr.addMark(from, to, schema.marks.link.create({ url: url.trim() }));
    view.dispatch(tr);
    hideLink(view, true);
  }

  function update(view: EditorView) {
    const narrow = typeof matchMedia !== "undefined" && matchMedia("(max-width: 719px)").matches;
    const sel = view.state.selection;
    const p = sel.$from.parent;
    const textSel = sel instanceof TextSelection && !sel.empty && !p.type.spec.code && sel.$from.sameParent(sel.$to);
    const focused = view.hasFocus() || focusInBar;
    const show = narrow ? focused : (textSel && focused) || linkMode;
    if (!show) {
      if (bar) bar.hidden = true;
      return;
    }
    const b = ensure(view);
    b.hidden = false;
    docked = narrow;
    b.classList.toggle("fmt--dock", docked);
    for (const btn of btns) {
      const el = b.querySelector<HTMLButtonElement>(`[data-cmd="${btn.id}"]`);
      if (!el) continue;
      if (btn.active) el.setAttribute("aria-pressed", String(btn.active(view.state)));
      el.hidden = !!btn.mobileOnly && !docked;
    }
    if (docked) {
      const vv = window.visualViewport;
      const bottom = vv ? Math.max(0, window.innerHeight - (vv.height + vv.offsetTop)) : 0;
      b.style.left = "";
      b.style.top = "";
      b.style.bottom = `${bottom}px`;
      return;
    }
    b.style.bottom = "";
    try {
      const start = view.coordsAtPos(sel.from);
      const end = view.coordsAtPos(sel.to);
      const host = (b.offsetParent ?? document.body).getBoundingClientRect();
      const w = b.offsetWidth || 320;
      const mid = (Math.min(start.left, end.left) + Math.max(start.right, end.right)) / 2;
      const left = Math.min(Math.max(8, mid - host.left - w / 2), host.width - w - 8);
      const top = start.top - host.top - (b.offsetHeight || 40) - 10;
      b.style.left = `${left}px`;
      b.style.top = `${top < 0 ? end.bottom - host.top + 10 : top}px`;
    } catch {
      /* test DOMs */
    }
  }

  return new Plugin({
    key: toolbarKey,
    props: {
      handleKeyDown(view, e) {
        if (e.key === "F10" && e.altKey) {
          const b = ensure(view);
          b.hidden = false;
          update(view);
          const first = b.querySelector<HTMLButtonElement>(".fmt__btn:not([hidden])");
          first?.focus();
          return true;
        }
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !view.state.selection.empty) {
          ensure(view);
          update(view);
          showLink(view);
          return true;
        }
        return false;
      },
      handleDOMEvents: {
        focus: (view) => (update(view), false),
        blur: (view) => (setTimeout(() => update(view), 0), false),
      },
    },
    view(view) {
      const onVV = () => docked && update(view);
      window.visualViewport?.addEventListener("resize", onVV);
      window.visualViewport?.addEventListener("scroll", onVV);
      return {
        update: (v) => update(v),
        destroy() {
          window.visualViewport?.removeEventListener("resize", onVV);
          window.visualViewport?.removeEventListener("scroll", onVV);
          bar?.remove();
          bar = null;
        },
      };
    },
  });
}
