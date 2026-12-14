/**
 * Slash menu as a plain ProseMirror plugin: type "/" at the start of an empty paragraph, filter
 * by typing, ArrowUp/ArrowDown/Enter/Escape, or tap an item. ~130 lines, no dependencies beyond
 * prosemirror-state/view (which Milkdown and Tiptap also expose, so the same plugin works there).
 */
import { Plugin, PluginKey, type EditorState } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";

export interface SlashItem {
  id: string;
  title: string;
  description: string;
  markdown: string;
}
export interface SlashOptions {
  items: SlashItem[];
  insert: (view: EditorView, markdown: string, from: number, to: number) => void;
}
interface SlashState {
  active: boolean;
  from: number;
  query: string;
  index: number;
}

export const slashKey = new PluginKey<SlashState>("slash");

function match(state: EditorState): { from: number; query: string } | null {
  const sel = state.selection;
  if (!sel.empty) return null;
  const $p = sel.$from;
  if (!$p.parent.isTextblock || $p.parent.type.spec.code) return null;
  const text = $p.parent.textBetween(0, $p.parentOffset, undefined, "￼");
  const m = /^\/([\w-]*)$/.exec(text);
  if (!m) return null;
  return { from: $p.start(), query: m[1] };
}

export function filterItems(items: SlashItem[], q: string) {
  const s = q.toLowerCase();
  return items.filter((i) => !s || i.id.includes(s) || i.title.toLowerCase().includes(s) || i.description.toLowerCase().includes(s));
}

export function slashMenu(opts: SlashOptions) {
  let menu: HTMLElement | null = null;
  const close = () => {
    menu?.remove();
    menu = null;
  };
  return new Plugin<SlashState>({
    key: slashKey,
    state: {
      init: () => ({ active: false, from: 0, query: "", index: 0 }),
      apply(tr, prev, _old, state) {
        const forced = tr.getMeta(slashKey) as Partial<SlashState> | undefined;
        const m = match(state);
        if (!m || forced?.active === false) return { active: false, from: 0, query: "", index: 0 };
        const index = forced?.index ?? (prev.active && prev.query === m.query ? prev.index : 0);
        return { active: true, from: m.from, query: m.query, index };
      },
    },
    props: {
      handleKeyDown(view, e) {
        const st = slashKey.getState(view.state)!;
        if (!st.active) return false;
        const list = filterItems(opts.items, st.query);
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          const d = e.key === "ArrowDown" ? 1 : -1;
          view.dispatch(view.state.tr.setMeta(slashKey, { index: (st.index + d + list.length) % Math.max(1, list.length) }));
          return true;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          const item = list[st.index];
          if (!item) return false;
          opts.insert(view, item.markdown, st.from, view.state.selection.from);
          return true;
        }
        if (e.key === "Escape") {
          view.dispatch(view.state.tr.setMeta(slashKey, { active: false }));
          return true;
        }
        return false;
      },
    },
    view(view) {
      return {
        update(view) {
          const st = slashKey.getState(view.state)!;
          if (!st.active) return close();
          const list = filterItems(opts.items, st.query);
          if (!menu) {
            menu = document.createElement("div");
            menu.className = "slash-menu";
            menu.setAttribute("role", "listbox");
            menu.setAttribute("aria-label", "Insert block");
            (view.dom.parentElement ?? document.body).append(menu);
          }
          menu.textContent = "";
          list.forEach((item, i) => {
            const el = document.createElement("div");
            el.className = "slash-menu__item";
            el.setAttribute("role", "option");
            el.setAttribute("aria-selected", String(i === st.index));
            el.dataset.id = item.id;
            const t = document.createElement("strong");
            t.textContent = item.title;
            const d = document.createElement("span");
            d.textContent = item.description;
            el.append(t, d);
            el.addEventListener("mousedown", (e) => {
              e.preventDefault();
              opts.insert(view, item.markdown, st.from, view.state.selection.from);
            });
            menu!.append(el);
          });
          if (!list.length) menu.textContent = "No matching blocks";
          // position under the caret (coordsAtPos is unavailable in some test DOMs)
          try {
            const c = view.coordsAtPos(view.state.selection.from);
            const host = menu.offsetParent?.getBoundingClientRect() ?? { left: 0, top: 0 };
            menu.style.left = `${Math.max(0, c.left - host.left)}px`;
            menu.style.top = `${c.bottom - host.top + 4}px`;
          } catch {
            /* ignore */
          }
        },
        destroy: close,
      };
    },
  });
}
