/**
 * Slash menu: type "/" at the start of an empty paragraph (or press the + control), filter by
 * typing, ArrowUp/ArrowDown/Enter/Escape, or click/tap. Evolved from the Phase A plugin:
 * grouped items with icons, a listbox wired to the editor with aria-activedescendant, a live
 * result count, and a bottom-sheet presentation on narrow screens.
 */
import { Plugin, PluginKey, type EditorState } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { icon } from "../lib/icons.ts";

export interface SlashItem {
  id: string;
  title: string;
  description: string;
  group: string;
  icon: string;
  markdown: string;
  keywords?: string;
}
export interface SlashOptions {
  items: SlashItem[];
  insert: (view: EditorView, item: SlashItem, from: number) => void;
  /** Element the menu is positioned within (default: the editor's parent). */
  host?: () => HTMLElement;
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
  if (!$p.parent.isTextblock || $p.parent.type.spec.code || $p.parent.type.name !== "paragraph") return null;
  const text = $p.parent.textBetween(0, $p.parentOffset, undefined, "￼");
  if ($p.parentOffset !== $p.parent.content.size) return null;
  const m = /^\/([\w -]{0,24})$/.exec(text);
  if (!m) return null;
  return { from: $p.start(), query: m[1] };
}

export function filterItems(items: SlashItem[], q: string): SlashItem[] {
  const s = q.trim().toLowerCase();
  if (!s) return items;
  const score = (i: SlashItem) => {
    const t = i.title.toLowerCase();
    if (t.startsWith(s) || i.id.startsWith(s)) return 0;
    if (t.split(/\s+/).some((w) => w.startsWith(s))) return 1;
    if ((i.keywords ?? "").includes(s)) return 2;
    if (i.description.toLowerCase().includes(s)) return 3;
    return -1;
  };
  return items
    .map((i) => [i, score(i)] as const)
    .filter(([, sc]) => sc >= 0)
    .sort((a, b) => a[1] - b[1])
    .map(([i]) => i);
}

let menuSeq = 0;

export function slashMenu(opts: SlashOptions) {
  let menu: HTMLElement | null = null;
  let list: HTMLElement | null = null;
  let live: HTMLElement | null = null;
  const menuId = `slash-${++menuSeq}`;
  const optId = (i: number) => `${menuId}-opt-${i}`;

  const close = (view?: EditorView) => {
    menu?.remove();
    menu = null;
    if (view) {
      view.dom.removeAttribute("aria-activedescendant");
      view.dom.removeAttribute("aria-controls");
    }
  };

  return new Plugin<SlashState>({
    key: slashKey,
    state: {
      init: () => ({ active: false, from: 0, query: "", index: 0 }),
      apply(tr, prev, _old, state) {
        const forced = tr.getMeta(slashKey) as Partial<SlashState> | undefined;
        const m = match(state);
        if (!m || forced?.active === false) return { active: false, from: 0, query: "", index: 0 };
        if (prev.active === false && !tr.docChanged && !forced) return prev; // don't reopen on mere cursor moves
        const index = forced?.index ?? (prev.active && prev.query === m.query ? prev.index : 0);
        return { active: true, from: m.from, query: m.query, index };
      },
    },
    props: {
      handleKeyDown(view, e) {
        const st = slashKey.getState(view.state)!;
        if (!st.active) return false;
        const items = filterItems(opts.items, st.query);
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          const d = e.key === "ArrowDown" ? 1 : -1;
          view.dispatch(view.state.tr.setMeta(slashKey, { index: (st.index + d + items.length) % Math.max(1, items.length) }));
          return true;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          const item = items[st.index];
          if (!item) return false;
          opts.insert(view, item, st.from);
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
          if (!st.active) return close(view);
          const items = filterItems(opts.items, st.query);
          if (!menu) {
            menu = document.createElement("div");
            menu.className = "slash float";
            menu.dataset.slash = "";
            const head = document.createElement("div");
            head.className = "slash__head";
            head.innerHTML = `<span class="mono-label">Insert block</span><span class="slash__hint"><kbd class="kbd">↑</kbd><kbd class="kbd">↓</kbd> choose <kbd class="kbd">↵</kbd> insert <kbd class="kbd">esc</kbd> close</span>`;
            list = document.createElement("div");
            list.id = menuId;
            list.className = "slash__list";
            list.setAttribute("role", "listbox");
            list.setAttribute("aria-label", "Insert block");
            live = document.createElement("div");
            live.className = "visually-hidden";
            live.setAttribute("role", "status");
            menu.append(head, list, live);
            (opts.host?.() ?? view.dom.parentElement ?? document.body).append(menu);
            view.dom.setAttribute("aria-controls", menuId);
          }
          list!.textContent = "";
          let group = "";
          let groupEl: HTMLElement | null = null;
          items.forEach((item, i) => {
            if (item.group !== group) {
              group = item.group;
              groupEl = document.createElement("div");
              groupEl.className = "slash__group";
              groupEl.setAttribute("role", "group");
              const gid = `${menuId}-g-${i}`;
              groupEl.setAttribute("aria-labelledby", gid);
              const label = document.createElement("div");
              label.className = "slash__group-label";
              label.id = gid;
              label.textContent = group;
              groupEl.append(label);
              list!.append(groupEl);
            }
            const el = document.createElement("div");
            el.className = "slash__item";
            el.id = optId(i);
            el.setAttribute("role", "option");
            el.setAttribute("aria-selected", String(i === st.index));
            el.dataset.id = item.id;
            el.innerHTML = `<span class="slash__icon">${icon(item.icon)}</span><span class="slash__text"><span class="slash__title"></span><span class="slash__desc"></span></span>`;
            el.querySelector(".slash__title")!.textContent = item.title;
            el.querySelector(".slash__desc")!.textContent = item.description;
            el.addEventListener("mousedown", (e) => {
              e.preventDefault();
              opts.insert(view, item, st.from);
            });
            groupEl!.append(el);
          });
          if (!items.length) {
            const empty = document.createElement("div");
            empty.className = "slash__empty";
            empty.textContent = `No block matches “${st.query}”.`;
            list!.append(empty);
          }
          live!.textContent = items.length ? `${items.length} blocks` : "No matching blocks";
          if (items.length) view.dom.setAttribute("aria-activedescendant", optId(st.index));
          else view.dom.removeAttribute("aria-activedescendant");
          list!.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
          position(view, menu!, st.from);
        },
        destroy: () => close(view),
      };
    },
  });
}

function position(view: EditorView, menu: HTMLElement, from: number) {
  if (matchMedia?.("(max-width: 719px)").matches) {
    menu.classList.add("slash--sheet");
    menu.style.left = menu.style.top = "";
    return;
  }
  menu.classList.remove("slash--sheet");
  try {
    const c = view.coordsAtPos(from);
    const host = (menu.offsetParent ?? document.body).getBoundingClientRect();
    const h = menu.offsetHeight || 360;
    const below = c.bottom + 8 + h < window.innerHeight;
    menu.style.left = `${Math.max(8, c.left - host.left - 12)}px`;
    menu.style.top = below ? `${c.bottom - host.top + 8}px` : `${c.top - host.top - h - 8}px`;
  } catch {
    /* coordsAtPos is unavailable in some test DOMs */
  }
}
