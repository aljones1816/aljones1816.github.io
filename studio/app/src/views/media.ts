/**
 * Media library (Phase E): a grid of uploaded images with alt text, caption, credit and where each
 * is used; upload by picker or drag and drop; safe delete. Also the two dialogs the editor uses:
 * "upload an image" (asks for alt text while it processes) and "choose from the library".
 *
 * Images are processed in the browser (media/pipeline.ts): orientation applied, public copies at
 * 640/1024/1600/2400 px with every byte of camera and location metadata gone. The original stays
 * in the studio's private storage and is never published.
 */
import type { Ctx, View } from "../app.ts";
import { MediaInUseError, type MediaItem, type StudioClient, type UploadProgress } from "../api/types.ts";
import { COLLECTIONS } from "../lib/collections.ts";
import { clear, h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { plural } from "../lib/text.ts";
import { ACCEPTED } from "../media/pipeline.ts";
import { emptyState } from "./empty.ts";

const ACCEPT_ATTR = ACCEPTED.join(",");
const kb = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const isImageFile = (f: File) => f.type.startsWith("image/") || /\.(jpe?g|png|webp|avif|heic|gif)$/i.test(f.name);

/** A thumbnail URL for a record: its smallest uploaded derivative, through the private API. */
function thumb(api: StudioClient, m: MediaItem): string | null {
  const f = [...m.files].filter((x) => x.uploaded).sort((a, b) => a.width - b.width)[0];
  return f ? api.mediaSrc(`/media/${m.id}/${f.name}`) : null;
}

function progressText(p: UploadProgress | null): string {
  if (!p) return "";
  const pct = Math.round(p.fraction * 100);
  return p.phase === "process" ? `Making web copies and removing location data… ${pct}%` : `Uploading… ${pct}%`;
}

// ---------------------------------------------------------------- upload dialog

export interface Inserted {
  url: string;
  alt: string;
  caption: string;
}

/**
 * Process and upload one image while asking for its alt text. Resolves with what to write in the
 * Markdown, or null if cancelled. The upload starts at once; alt text can be typed meanwhile.
 */
export function uploadDialog(api: StudioClient, file: File, opts: { insert?: boolean } = {}): Promise<Inserted | null> {
  return new Promise((resolve) => {
    let item: MediaItem | null = null;
    let failed: Error | null = null;
    let settled = false;
    const preview = h("img", { class: "mup__img", alt: "" });
    const objUrl = URL.createObjectURL(file);
    preview.src = objUrl;
    const status = h("p", { class: "mup__status mono", role: "status" }, progressText({ phase: "process", fraction: 0 }));
    const bar = h("span", { class: "mup__bar", "aria-hidden": "true" }, h("span", null));
    const alt = h("textarea", { class: "textarea", id: "mup-alt", rows: 3, placeholder: "Describe what the image shows for someone who cannot see it.", "aria-describedby": "mup-alt-hint" });
    const caption = h("input", { class: "input", id: "mup-cap", type: "text", placeholder: "Optional" });
    const credit = h("input", { class: "input", id: "mup-credit", type: "text", placeholder: "Optional, e.g. photo by …" });
    const go = h("button", { class: "btn btn--primary", type: "button", disabled: true }, opts.insert ? "Insert image" : "Save");
    const hint = h("p", { class: "field__hint", id: "mup-alt-hint" }, "Required before publishing. Written into the page, and kept in the library as the default for next time.");
    const dlg = h(
      "dialog",
      { class: "dialog pub mup", "aria-labelledby": "mup-title" },
      h("header", { class: "pub__head" }, h("div", null, h("p", { class: "mono-label" }, "Media library"), h("h2", { class: "pub__title", id: "mup-title" }, "Add an image")), h("button", { class: "icon-btn", type: "button", "aria-label": "Cancel", html: icon("close"), on: { click: () => finish(null) } })),
      h(
        "div",
        { class: "pub__body mup__body" },
        h("figure", { class: "mup__fig" }, preview, h("figcaption", { class: "mono" }, file.name || "Pasted image", " · ", kb(file.size))),
        h("div", { class: "mup__fields" }, h("label", { class: "field", for: "mup-alt" }, h("span", { class: "field__label" }, "Alt text"), alt, hint), h("label", { class: "field", for: "mup-cap" }, h("span", { class: "field__label" }, "Caption"), caption), h("label", { class: "field", for: "mup-credit" }, h("span", { class: "field__label" }, "Credit"), credit), h("div", { class: "mup__progress" }, bar, status)),
      ),
      h("div", { class: "pub__foot" }, h("p", { class: "pub__why" }, "Location and camera data are removed from the public copies. The original stays private."), h("div", { class: "pub__actions" }, h("button", { class: "btn btn--quiet", type: "button", on: { click: () => finish(null) } }, "Cancel"), go)),
    );
    const setBar = (f: number) => ((bar.firstChild as HTMLElement).style.width = `${Math.round(f * 100)}%`);
    const finish = async (r: Inserted | null) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(objUrl);
      if (dlg.open) dlg.close();
      dlg.remove();
      resolve(r);
    };
    go.addEventListener("click", async () => {
      if (!item) return;
      const meta = { alt: alt.value.trim(), caption: caption.value.trim(), credit: credit.value.trim() };
      go.disabled = true;
      try {
        if (meta.alt !== item.alt || meta.caption !== item.caption || meta.credit !== item.credit) item = await api.updateMedia(item.id, meta);
      } catch {
        /* the record keeps its old text; the Markdown still gets this alt */
      }
      void finish({ url: item.markdownUrl ?? "", alt: meta.alt, caption: meta.caption });
    });
    dlg.addEventListener("cancel", (e) => (e.preventDefault(), void finish(null)));
    document.body.append(dlg);
    dlg.showModal();
    alt.focus();
    api
      .uploadMedia(file, {}, (p) => {
        status.textContent = progressText(p);
        setBar(p.phase === "process" ? p.fraction * 0.3 : 0.3 + p.fraction * 0.7);
      })
      .then((m) => {
        item = m;
        setBar(1);
        status.textContent = `Ready · ${m.width}×${m.height} · ${plural(m.files.length, "web copy", "web copies")}, metadata removed`;
        if (!alt.value && m.alt) alt.value = m.alt;
        if (!caption.value && m.caption) caption.value = m.caption;
        if (!credit.value && m.credit) credit.value = m.credit;
        go.disabled = false;
      })
      .catch((e: Error) => {
        failed = e;
        status.textContent = "";
        dlg.querySelector(".mup__progress")!.replaceWith(h("p", { class: "mup__error", role: "alert" }, h("span", { html: icon("error", "icon icon--sm") }), failed.message));
      });
  });
}

// ---------------------------------------------------------------- picker

/** Choose an image from the library (or upload a new one). Resolves with what to insert. */
export function pickMedia(api: StudioClient): Promise<Inserted | null> {
  return new Promise((resolve) => {
    let done = false;
    const grid = h("ul", { class: "mpick", role: "list" });
    const input = h("input", { type: "file", accept: ACCEPT_ATTR, hidden: true });
    const dlg = h(
      "dialog",
      { class: "dialog pub mpick-dlg", "aria-labelledby": "mpick-title" },
      h("header", { class: "pub__head" }, h("div", null, h("p", { class: "mono-label" }, "Media library"), h("h2", { class: "pub__title", id: "mpick-title" }, "Choose an image")), h("button", { class: "icon-btn", type: "button", "aria-label": "Cancel", html: icon("close"), on: { click: () => finish(null) } })),
      h("div", { class: "pub__body" }, h("p", { class: "pub__loading mono", role: "status" }, h("span", { class: "pulse", "aria-hidden": "true" }), "Loading the library…"), grid),
      h("div", { class: "pub__foot" }, h("span", null), h("div", { class: "pub__actions" }, h("button", { class: "btn btn--quiet", type: "button", on: { click: () => finish(null) } }, "Cancel"), h("button", { class: "btn", type: "button", on: { click: () => input.click() } }, h("span", { html: icon("plus") }), "Upload new…")), input),
    );
    const finish = (r: Inserted | null) => {
      if (done) return;
      done = true;
      if (dlg.open) dlg.close();
      dlg.remove();
      resolve(r);
    };
    input.addEventListener("change", async () => {
      const f = input.files?.[0];
      if (!f) return;
      dlg.close();
      const r = await uploadDialog(api, f, { insert: true });
      finish(r);
    });
    dlg.addEventListener("cancel", (e) => (e.preventDefault(), finish(null)));
    document.body.append(dlg);
    dlg.showModal();
    api
      .listMedia()
      .then((list) => {
        dlg.querySelector(".pub__loading")?.remove();
        const ready = list.filter((m) => m.status === "ready" && m.markdownUrl);
        if (!ready.length) grid.replaceWith(h("p", { class: "pub__stats" }, "The library is empty. Upload an image to start."));
        for (const m of ready) {
          const src = thumb(api, m);
          grid.append(h("li", null, h("button", { class: "mpick__item", type: "button", on: { click: () => finish({ url: m.markdownUrl!, alt: m.alt, caption: m.caption }) } }, src ? h("img", { src, alt: "", loading: "lazy" }) : null, h("span", { class: "mpick__name" }, m.alt || m.originalName), !m.alt ? h("span", { class: "mpick__warn mono" }, "No alt text") : null)));
        }
        grid.querySelector("button")?.focus();
      })
      .catch((e: Error) => dlg.querySelector(".pub__loading")?.replaceWith(h("p", { class: "mup__error", role: "alert" }, e.message)));
  });
}

/** What the rich editor needs from the library. */
export function mediaHooks(api: StudioClient) {
  return {
    src: (url: string) => api.mediaSrc(url),
    pick: () => pickMedia(api),
    upload: (file: File) => uploadDialog(api, file, { insert: true }),
    accepts: isImageFile,
  };
}

// ---------------------------------------------------------------- library page

export async function mediaView(_m: unknown, ctx: Ctx): Promise<View> {
  const { api } = ctx;
  const grid = h("ul", { class: "mlib", role: "list", "aria-label": "Images" });
  const count = h("p", { class: "mlib__count mono" });
  const input = h("input", { type: "file", accept: ACCEPT_ATTR, multiple: true, hidden: true });
  const live = h("p", { class: "visually-hidden", role: "status" });
  let items: MediaItem[] = [];

  const upload = async (files: File[]) => {
    for (const f of files.filter(isImageFile)) {
      const r = await uploadDialog(api, f);
      if (r) live.textContent = "Image added to the library.";
    }
    await load();
  };

  const card = (m: MediaItem) => {
    const src = thumb(api, m);
    const usedIn = m.usage.length;
    const pub = m.usage.some((u) => u.published);
    // A textarea's text is its content, not a value attribute.
    const altIn = h("textarea", { class: "textarea mlib__alt", rows: 2, placeholder: "Alt text (required to publish)", "aria-label": `Alt text for ${m.originalName}` }, m.alt);
    const capIn = h("input", { class: "input", type: "text", value: m.caption, placeholder: "Caption", "aria-label": `Caption for ${m.originalName}` });
    const credIn = h("input", { class: "input", type: "text", value: m.credit, placeholder: "Credit", "aria-label": `Credit for ${m.originalName}` });
    const msg = h("p", { class: "mlib__msg", "aria-live": "polite" });
    const save = async () => {
      const meta = { alt: altIn.value.trim(), caption: capIn.value.trim(), credit: credIn.value.trim() };
      if (meta.alt === m.alt && meta.caption === m.caption && meta.credit === m.credit) return;
      try {
        Object.assign(m, await api.updateMedia(m.id, meta));
        msg.textContent = "Saved.";
        el.classList.toggle("mlib__card--no-alt", !m.alt);
      } catch (e) {
        msg.textContent = (e as Error).message;
      }
    };
    for (const i of [altIn, capIn, credIn]) i.addEventListener("change", () => void save());
    const del = async (force = false) => {
      try {
        await api.deleteMedia(m.id, force);
        live.textContent = "Image deleted.";
        await load();
      } catch (e) {
        if (e instanceof MediaInUseError && !e.published && !force) {
          if (confirm(`${e.message}\n\n${e.usage.map((u) => `· ${u.title || u.slug} (${COLLECTIONS[u.collection as keyof typeof COLLECTIONS]?.label ?? u.collection})`).join("\n")}\n\nThe drafts will show a missing image.`)) await del(true);
        } else msg.textContent = (e as Error).message;
      }
    };
    const usage = usedIn
      ? h("ul", { class: "mlib__usage", role: "list" }, ...m.usage.map((u) => h("li", null, h("a", { href: `/doc/${u.id}`, "data-link": "" }, u.title || u.slug), h("span", { class: "mono" }, u.published ? (u.draft ? " · published" : " · published copy only") : " · draft"))))
      : h("p", { class: "mlib__unused mono" }, "Not used yet");
    const el = h(
      "li",
      { class: `mlib__card${m.alt ? "" : " mlib__card--no-alt"}` },
      h("div", { class: "mlib__thumb" }, src ? h("img", { src, alt: m.alt, loading: "lazy", width: m.width, height: m.height }) : h("span", { class: "mono" }, "Uploading…")),
      h(
        "div",
        { class: "mlib__meta" },
        h("p", { class: "mlib__name mono", title: m.originalName }, m.originalName),
        h("p", { class: "mlib__dims mono" }, `${m.width}×${m.height} · ${m.files.map((f) => f.width).join(" / ")} px · ${m.files[0]?.type.split("/")[1] ?? ""}`, m.status !== "ready" ? " · incomplete" : ""),
        altIn,
        h("div", { class: "mlib__row" }, capIn, credIn),
        usage,
        h(
          "div",
          { class: "mlib__actions" },
          m.markdownUrl ? h("button", { class: "btn btn--quiet btn--sm", type: "button", on: { click: () => void navigator.clipboard?.writeText(`![${m.alt}](${m.markdownUrl})`).then(() => (msg.textContent = "Markdown copied.")) } }, "Copy Markdown") : null,
          h("button", { class: "btn btn--quiet btn--sm mlib__del", type: "button", disabled: pub, title: pub ? "On the public site: remove it from the published pages first" : undefined, on: { click: () => void del() } }, h("span", { html: icon("trash", "icon icon--sm") }), pub ? "Published" : "Delete"),
        ),
        msg,
      ),
    );
    return el;
  };

  const render = () => {
    clear(grid);
    const noAlt = items.filter((m) => !m.alt).length;
    count.textContent = items.length ? `${plural(items.length, "image")}${noAlt ? ` · ${noAlt} without alt text` : ""}` : "";
    if (!items.length) {
      grid.append(h("li", { class: "mlib__empty" }, emptyState({ title: "No images yet", body: "Drag images here, paste them into a document, or upload from your phone. Location data is removed from the public copies.", plate: "lake-travis-01", action: { label: "Upload images", onClick: () => input.click() } })));
      return;
    }
    grid.append(...items.map(card));
  };
  const load = async () => {
    try {
      items = await api.listMedia();
      render();
    } catch (e) {
      clear(grid);
      grid.append(h("li", { class: "mup__error", role: "alert" }, (e as Error).message));
    }
  };

  input.addEventListener("change", () => void upload([...(input.files ?? [])]).finally(() => (input.value = "")));
  const drop = h(
    "div",
    { class: "mlib__drop", tabindex: "-1" },
    h("p", null, h("span", { html: icon("media") }), " Drop images anywhere on this page, or ", h("button", { class: "btn btn--sm", type: "button", on: { click: () => input.click() } }, "choose files"), input),
    h("p", { class: "field__hint" }, "JPEG, PNG, WebP, AVIF, HEIC or GIF, up to 30 MB. SVG is not accepted."),
  );
  const el = h(
    "div",
    { class: "page page--media" },
    h("header", { class: "page__head" }, h("div", { class: "page__bar" }, ctx.app.menuButton(), h("p", { class: "mono-label page__kicker" }, "Images and files")), h("h1", { class: "page__title" }, "Media library"), h("p", { class: "page__lede" }, "Alt text, captions and credits, and where each image is used. Public copies never carry location data.")),
    drop,
    count,
    grid,
    live,
  );
  const over = (e: DragEvent) => {
    if (![...(e.dataTransfer?.types ?? [])].includes("Files")) return;
    e.preventDefault();
    el.classList.add("is-dragging");
  };
  el.addEventListener("dragover", over);
  el.addEventListener("dragleave", (e) => (e.target === el || !el.contains(e.relatedTarget as Node)) && el.classList.remove("is-dragging"));
  el.addEventListener("drop", (e) => {
    el.classList.remove("is-dragging");
    const files = [...(e.dataTransfer?.files ?? [])];
    if (!files.length) return;
    e.preventDefault();
    void upload(files);
  });
  await load();
  return { title: "Media library", el };
}
