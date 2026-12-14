/** A tiny hyperscript helper: the studio shell is a handful of imperative views, no framework. */
type Child = Node | string | number | false | null | undefined | Child[];
type Props = Record<string, unknown> & { class?: string; html?: string; on?: Record<string, EventListener> };

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") el.className = String(v);
      else if (k === "html") el.innerHTML = String(v);
      else if (k === "on") for (const [ev, fn] of Object.entries(v as Record<string, EventListener>)) el.addEventListener(ev, fn);
      else if (k === "dataset") Object.assign(el.dataset, v);
      else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
      else if (k in el && typeof v !== "string" && k !== "list") (el as unknown as Record<string, unknown>)[k] = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el: Node, children: Child[]) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.appendChild(typeof c === "object" ? c : document.createTextNode(String(c)));
  }
}

/** Parse a trusted, app-authored HTML snippet (icons) into a node. */
export function frag(html: string): DocumentFragment {
  const t = document.createElement("template");
  t.innerHTML = html;
  return t.content;
}

export function clear(el: Element) {
  while (el.firstChild) el.firstChild.remove();
}

let uid = 0;
export const nextId = (p = "ss") => `${p}-${++uid}`;

/** Keep focus inside `root` while it is open (dialogs use native <dialog> instead). */
export function focusables(root: Element): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]')].filter((e) => !e.closest("[hidden]"));
}

/** Roving tabindex for toolbars and radio-like groups: arrow keys move, Tab leaves. */
export function roving(container: HTMLElement, selector: string, orientation: "horizontal" | "vertical" | "both" = "horizontal") {
  const items = () => [...container.querySelectorAll<HTMLElement>(selector)].filter((e) => !(e as HTMLButtonElement).disabled && !e.hidden);
  const sync = (active?: HTMLElement) => items().forEach((e, i) => (e.tabIndex = (active ? e === active : i === 0) ? 0 : -1));
  sync(items().find((e) => e.getAttribute("aria-checked") === "true" || e.getAttribute("aria-pressed") === "true"));
  container.addEventListener("keydown", (ev) => {
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (i < 0) return;
    const next = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number>;
    const horiz = ev.key === "ArrowRight" || ev.key === "ArrowLeft";
    if (ev.key in next && (orientation === "both" || (orientation === "horizontal") === horiz)) {
      ev.preventDefault();
      const t = list[(i + next[ev.key] + list.length) % list.length];
      sync(t);
      t.focus();
    } else if (ev.key === "Home" || ev.key === "End") {
      ev.preventDefault();
      const t = ev.key === "Home" ? list[0] : list[list.length - 1];
      sync(t);
      t.focus();
    }
  });
  container.addEventListener("focusin", (ev) => {
    if (items().includes(ev.target as HTMLElement)) sync(ev.target as HTMLElement);
  });
  return { sync };
}
