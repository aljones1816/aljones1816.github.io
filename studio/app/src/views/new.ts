/**
 * /new/:collection. Clicking an in-app "New note" link creates the document at once. Any other
 * arrival creates nothing until the author presses "Start writing". That covers a first load of
 * the URL, back/forward, and a link or redirect from another site. A GET must never change data:
 * otherwise any site could fill the library with empty drafts by linking here (REVIEW_SECURITY SEC-09).
 */
import type { Ctx, View } from "../app.ts";
import type { Match } from "../router.ts";
import type { Collection } from "../api/types.ts";
import { COLLECTIONS } from "../lib/collections.ts";
import { h } from "../lib/dom.ts";

export async function newView(m: Match, ctx: Ctx): Promise<View> {
  const collection = m.params.collection as Collection;
  const def = Object.prototype.hasOwnProperty.call(COLLECTIONS, collection) ? COLLECTIONS[collection] : null;
  if (!def) throw new Error(`No collection “${m.params.collection}”.`);
  const start = async () => {
    const doc = await ctx.api.createDocument(collection);
    queueMicrotask(() => void ctx.router.navigate(`/doc/${doc.id}`, { replace: true }));
  };
  if (m.user) {
    await start();
    return { el: document.createElement("div"), title: "New" };
  }
  let busy = false;
  const button = h("button", { class: "btn btn--primary", type: "button", "data-testid": "start-writing" }, "Start writing");
  button.addEventListener("click", () => {
    if (busy) return;
    busy = true;
    button.setAttribute("disabled", "");
    start().catch((e) => {
      busy = false;
      button.removeAttribute("disabled");
      throw e;
    });
  });
  const el = h(
    "div",
    { class: "empty" },
    h("div", { class: "empty__text" }, h("h2", { class: "empty__title" }, `New ${def.singular.toLowerCase()}`), h("p", { class: "empty__body" }, `Start a new ${def.singular.toLowerCase()} in ${def.label}. Nothing is created until you press the button.`), button),
  );
  return { el, title: `New ${def.singular.toLowerCase()}` };
}
