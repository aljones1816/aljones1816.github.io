/**
 * The editor screen: a restrained header (location, mode, honest save status, publish), a calm
 * writing canvas (title, deck, body), an optional inspector, a quiet footer, focus mode, source
 * mode, preview, revision viewing and the publish dialog.
 */
import { TextSelection } from "prosemirror-state";
import type { Match } from "../router.ts";
import type { Ctx, RouteName, View } from "../app.ts";
import type { PublishCheck, Revision, StudioDocument } from "../api/types.ts";
import { DocumentEditor, type Mode } from "../editor/modes.ts";
import { COLLECTIONS, validateFields, type YamlValue } from "../lib/collections.ts";
import { h, clear } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { onPrefs, prefs, setPrefs } from "../lib/prefs.ts";
import { SaveController, type SaveState } from "../lib/save.ts";
import { formatDate, formatTime, plural, readingMinutes, relative, wordCount } from "../lib/text.ts";
import { diffLines } from "../lib/diff.ts";
import { splitFrontmatter } from "@survey-studio/render";
import { TERRAIN } from "../api/seed.ts";
import { Inspector, type InspectorTab } from "./inspector.ts";
import { PreviewPane, type PreviewWidth } from "./preview.ts";
import { PublishDialog } from "./publish.ts";
import { statusChip } from "./library.ts";

type ViewMode = Mode | "preview";

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = isMac ? "⌘" : "Ctrl";

export function saveLabel(s: SaveState): { text: string; detail: string; icon: string; tone: string } {
  switch (s.kind) {
    case "saved":
      return { text: "Saved", detail: `Saved to the studio at ${formatTime(s.at)}`, icon: "check", tone: "ok" };
    case "saving":
      return { text: "Saving…", detail: "Sending your latest changes", icon: "", tone: "busy" };
    case "unsaved":
      return { text: "Unsaved changes", detail: "Will save in a moment", icon: "", tone: "pending" };
    case "offline":
      return { text: "Offline", detail: "Not saved. Will save when the connection returns.", icon: "cloudOff", tone: "warn" };
    case "failed":
      return { text: "Save failed", detail: s.message, icon: "error", tone: "error" };
    case "conflict":
      return { text: "Conflict", detail: "Changed elsewhere; your edits are not saved", icon: "conflict", tone: "error" };
  }
}

/** The save status control. Exported for the state specimen. */
export function saveIndicator(s: SaveState, onClick?: () => void) {
  const l = saveLabel(s);
  const mark = l.icon ? h("span", { class: "save__icon", html: icon(l.icon, "icon icon--sm") }) : h("span", { class: `save__mark save__mark--${l.tone}`, "aria-hidden": "true" });
  return h("button", { class: `save save--${l.tone}`, type: "button", title: l.detail, "data-state": s.kind, on: { click: () => onClick?.() } }, mark, h("span", { class: "save__text" }, l.text), h("span", { class: "visually-hidden" }, `. ${l.detail}`));
}

export async function editorView(m: Match<RouteName>, ctx: Ctx): Promise<View> {
  const { api, router, app } = ctx;
  let doc: StudioDocument = await api.getDocument(m.params.id);
  const def = COLLECTIONS[doc.collection];
  let mode: ViewMode = m.params.mode === "source" ? "source" : m.params.mode === "preview" ? "preview" : "rich";
  if (m.params.mode && !["source", "preview"].includes(m.params.mode)) throw new Error(`Unknown mode “${m.params.mode}”.`);
  let slug = doc.slug;
  let focus = false;
  const catalog = {
    terrain: TERRAIN.map((t) => ({ id: t.id, title: t.caption })),
    projects: (await api.listDocuments({ collection: "projects" })).map((d) => ({ id: d.slug, title: d.title })),
    articles: (await api.listDocuments({ collection: "notes" })).filter((d) => d.status !== "draft").map((d) => ({ id: d.slug, title: d.title })),
  };

  // ---------------- canvas ----------------
  const overlay = h("div", { class: "ed-overlay" });
  const richHost = h("div", { class: "ed-rich" });
  const sourceHost = h("div", { class: "ed-source" });
  const revHost = h("div", { class: "revview", hidden: true });
  // The visible title is a textarea; screen readers still get a page heading.
  const pageHeading = h("h1", { class: "visually-hidden" });
  const title = h("textarea", { class: "canvas__title", rows: 1, placeholder: "Title", "aria-label": "Title", spellcheck: "true" });
  const deck = h("textarea", { class: "canvas__deck", rows: 1, placeholder: "A sentence on what this is about", "aria-label": "Description" });
  const titleMsg = h("p", { class: "canvas__msg", id: "title-msg", "aria-live": "polite" });
  const deckMsg = h("p", { class: "canvas__msg", id: "deck-msg", "aria-live": "polite" });
  title.setAttribute("aria-describedby", "title-msg");
  deck.setAttribute("aria-describedby", "deck-msg");
  const kicker = h("p", { class: "canvas__kicker mono-label" });
  const canvas = h(
    "div",
    { class: "canvas" },
    h("header", { class: "canvas__head" }, kicker, title, titleMsg, deck, deckMsg),
    h("div", { class: "canvas__body" }, richHost, sourceHost, revHost),
  );
  const scroller = h("div", { class: "ed-scroll" }, canvas, overlay);

  const editor = new DocumentEditor(richHost, sourceHost, doc.source, {
    resolvers: api.resolvers(),
    catalog,
    overlayHost: () => overlay,
    lineNumbers: prefs().lineNumbers,
    label: "Body",
    onEdit: () => edited(),
  });

  const autosize = (t: HTMLTextAreaElement) => {
    t.style.height = "auto";
    t.style.height = `${t.scrollHeight}px`;
  };
  const syncHead = () => {
    const data = editor.frontmatter;
    pageHeading.textContent = `Editing: ${(typeof data.title === "string" && data.title.trim()) || "Untitled"}`;
    if (document.activeElement !== title) title.value = typeof data.title === "string" ? data.title : "";
    if (document.activeElement !== deck) deck.value = typeof data.description === "string" ? data.description : "";
    requestAnimationFrame(() => (autosize(title), autosize(deck)));
  };
  title.addEventListener("input", () => {
    title.value = title.value.replace(/\n/g, " ");
    autosize(title);
    editor.setField("title", title.value);
  });
  deck.addEventListener("input", () => {
    deck.value = deck.value.replace(/\n/g, " ");
    autosize(deck);
    editor.setField("description", deck.value);
  });
  title.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      deck.focus();
    }
  });
  deck.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      editor.rich.focusStart();
    }
  });

  // ---------------- save ----------------
  const saveSlot = h("div", { class: "save-slot", role: "status", "aria-live": "polite", "aria-atomic": "true" });
  const banner = h("div", { class: "ed-banner-slot" });
  const save = new SaveController({
    api,
    docId: doc.id,
    version: doc.version,
    savedAt: doc.updatedAt,
    read: () => editor.value,
    extra: () => (slug !== doc.slug ? { slug } : {}),
    onState: (s) => renderSave(s),
    onSaved: (r) => {
      doc = { ...doc, version: r.version, updatedAt: r.savedAt, status: r.status as StudioDocument["status"], slug, source: editor.value };
      renderKicker();
      renderPublishBtn();
    },
  });
  (window as unknown as { __save?: SaveController }).__save = save;

  function renderSave(s: SaveState) {
    clear(saveSlot);
    saveSlot.append(saveIndicator(s, () => (s.kind === "failed" ? void save.save() : undefined)));
    clear(banner);
    if (s.kind === "offline")
      banner.append(
        bannerEl("warn", "cloudOff", "You are offline.", "Your latest changes are not saved yet. Keep this tab open: they will save as soon as the connection returns.", []),
      );
    else if (s.kind === "failed") {
      const secs = s.retryAt ? Math.max(1, Math.round((s.retryAt - Date.now()) / 1000)) : null;
      banner.append(bannerEl("error", "error", "Saving failed.", `${s.message} Your changes are still here${secs ? `; retrying in ${secs} s` : ""}.`, [h("button", { class: "btn btn--sm", type: "button", on: { click: () => void save.save() } }, "Retry now")]));
    } else if (s.kind === "conflict")
      banner.append(
        bannerEl(
          "error",
          "conflict",
          "This document changed somewhere else.",
          `Another tab or device saved version ${s.theirs.version} at ${formatTime(s.theirs.savedAt)}, after this copy was opened. Your edits here are not saved yet.`,
          [
            h("button", { class: "btn btn--sm", type: "button", on: { click: () => showCompare(s.theirs.source) } }, "Compare"),
            h("button", { class: "btn btn--sm", type: "button", on: { click: () => resolveConflict("theirs") } }, "Use the other version"),
            h("button", { class: "btn btn--sm btn--primary", type: "button", on: { click: () => resolveConflict("mine") } }, "Keep mine"),
          ],
        ),
      );
    scroller.classList.toggle("has-banner", !!banner.firstChild);
  }

  function resolveConflict(choice: "mine" | "theirs") {
    const theirs = save.resolve(choice);
    if (theirs !== null) {
      editor.load(theirs);
      syncHead();
    }
    closeRevision();
  }

  let pendingRefresh: ReturnType<typeof setTimeout> | undefined;
  function edited() {
    save.edited();
    clearTimeout(pendingRefresh);
    pendingRefresh = setTimeout(() => {
      renderCounts();
      validateHead();
      inspector.refresh();
      if (mode === "preview") void preview?.refresh();
    }, 300);
  }

  // ---------------- header ----------------
  const crumb = h(
    "nav",
    { class: "ed-crumb", "aria-label": "Location" },
    h("a", { class: "ed-crumb__coll", href: `/collection/${doc.collection}` }, def.label),
    h("span", { class: "ed-crumb__sep", "aria-hidden": "true" }, "/"),
    h("span", { class: "ed-crumb__slug mono", "aria-current": "page" }, slug),
  );
  const modeLink = (k: ViewMode, label: string, ic: string, keys: string) =>
    h("a", { class: "seg__opt", href: `/doc/${doc.id}${k === "rich" ? "" : "/" + k}`, "data-mode": k, title: `${label} (${keys})` }, h("span", { html: icon(ic) }), h("span", { class: "seg__label" }, label));
  const modes = h("nav", { class: "seg ed-modes", "aria-label": "Editing mode" }, modeLink("rich", "Write", "write", `${MOD}+Alt+1`), modeLink("source", "Source", "source", `${MOD}+Alt+2`), modeLink("preview", "Preview", "eye", `${MOD}+Alt+3`));
  const btnHistory = h("button", { class: "icon-btn", type: "button", "aria-label": "Revision history", title: "Revision history", "aria-expanded": "false", "aria-controls": "inspector", html: icon("history"), on: { click: () => togglePanel("history") } });
  const btnInspector = h("button", { class: "icon-btn", type: "button", "aria-label": "Document details", title: `Document details (${MOD}+Alt+I)`, "aria-expanded": "false", "aria-controls": "inspector", html: icon("inspector"), on: { click: () => togglePanel("details") } });
  const btnFocus = h("button", { class: "icon-btn", type: "button", "aria-label": "Focus mode", title: `Focus mode (${MOD}+Shift+F)`, "aria-pressed": "false", html: icon("focus"), on: { click: () => setFocus(!focus) } });
  const btnPublish = h("button", { class: "btn btn--primary ed-publish", type: "button", on: { click: () => void openPublish() } });
  const exitFocus = h("button", { class: "btn btn--quiet btn--sm ed-exit-focus", type: "button", on: { click: () => setFocus(false) } }, "Exit focus", h("kbd", { class: "kbd" }, "esc"));
  const head = h(
    "header",
    { class: "ed-head" },
    h("div", { class: "ed-head__start" }, app.menuButton(), crumb),
    modes,
    h("div", { class: "ed-head__end" }, saveSlot, h("span", { class: "ed-head__tools" }, btnHistory, btnInspector, btnFocus), btnPublish, exitFocus),
  );

  function renderPublishBtn() {
    clear(btnPublish);
    btnPublish.append(h("span", { html: icon("publish") }), doc.publishedSource === null ? "Publish" : "Update");
    btnPublish.disabled = doc.status === "published" && slug === doc.slug;
    btnPublish.title = btnPublish.disabled ? "The public copy is up to date" : doc.publishedSource === null ? "Review and publish" : "Review and publish your changes";
  }
  function renderKicker() {
    clear(kicker);
    const date = editor.frontmatter.date;
    kicker.append(h("span", null, def.singular), h("span", { "aria-hidden": "true" }, "·"), statusChip(doc.status));
    if (typeof date === "string") kicker.append(h("span", { class: "canvas__date" }, h("span", { "aria-hidden": "true" }, "· "), formatDate(date)));
    crumb.querySelector(".ed-crumb__slug")!.textContent = slug || "untitled";
  }

  // ---------------- footer ----------------
  const counts = h("span", { class: "ed-foot__counts mono" });
  const modeName = h("span", { class: "ed-foot__mode mono" });
  const lnToggle = h("label", { class: "check ed-foot__ln" }, h("input", { type: "checkbox", checked: prefs().lineNumbers, on: { change: (e: Event) => setPrefs({ lineNumbers: (e.target as HTMLInputElement).checked }) } }), h("span", { class: "mono" }, "Line numbers"));
  const foot = h(
    "footer",
    { class: "ed-foot" },
    h("div", { class: "ed-foot__start" }, counts, modeName),
    h("div", { class: "ed-foot__end" }, lnToggle, h("span", { class: "ed-foot__hint mono" }, h("kbd", { class: "kbd" }, "/"), " blocks  ", h("kbd", { class: "kbd" }, "Alt F10"), " format"), h("button", { class: "btn btn--quiet btn--sm", type: "button", on: { click: () => setFocus(true) } }, h("span", { html: icon("focus", "icon icon--sm") }), "Focus")),
  );
  function renderCounts() {
    const w = wordCount(editor.value);
    counts.textContent = `${plural(w, "word")} · ${readingMinutes(w)} min read`;
  }

  // ---------------- validation on the canvas ----------------
  function validateHead() {
    const issues = validateFields(doc.collection, editor.frontmatter, { slug: slug || "x" });
    const show = (el: HTMLElement, input: HTMLTextAreaElement, key: string) => {
      const i = issues.find((x) => x.field === key);
      el.textContent = i && (input.value || input.dataset.touched || doc.publishedSource !== null || i.level === "warning") ? i.message : "";
      el.className = `canvas__msg${i ? ` canvas__msg--${i.level}` : ""}`;
      input.setAttribute("aria-invalid", String(!!i && i.level === "error" && !!el.textContent));
    };
    show(titleMsg, title, "title");
    show(deckMsg, deck, "description");
  }
  title.addEventListener("blur", () => ((title.dataset.touched = "1"), validateHead()));
  deck.addEventListener("blur", () => ((deck.dataset.touched = "1"), validateHead()));

  // ---------------- inspector ----------------
  const inspector = new Inspector({
    doc: () => ({ ...doc, source: editor.value, slug }),
    data: () => editor.frontmatter,
    fmErrors: () => editor.frontmatterErrors,
    slug: () => slug,
    setSlug: (s) => {
      slug = s;
      renderKicker();
      renderPublishBtn();
      edited();
    },
    setField: (k: string, v: YamlValue | undefined) => {
      editor.setField(k, v);
      if (k === "date") renderKicker();
    },
    slugTaken: () => false,
    richDoc: () => editor.rich.view.state.doc,
    gotoHeading: (i) => {
      let n = -1;
      let target = -1;
      editor.rich.view.state.doc.forEach((node, pos) => {
        if (node.type.name === "heading" && ++n === i && target < 0) target = pos;
      });
      if (target < 0) return;
      if (mode !== "rich") void router.navigate(`/doc/${doc.id}`);
      const v = editor.rich.view;
      v.dispatch(v.state.tr.setSelection(TextSelection.near(v.state.doc.resolve(target + 1))).scrollIntoView());
      v.focus();
    },
    loadRevisions: async () => {
      await save.save();
      return api.listRevisions(doc.id);
    },
    viewRevision: (r, all) => (r ? showRevision(r, all) : closeRevision()),
    openSource: () => void router.navigate(`/doc/${doc.id}/source${location.search}`),
    close: () => togglePanel(null),
    onTab: (t) => {
      router.setQuery({ panel: t });
      btnHistory.setAttribute("aria-expanded", String(panelOpen && t === "history"));
      btnInspector.setAttribute("aria-expanded", String(panelOpen && t !== "history"));
    },
  });
  inspector.el.id = "inspector";
  let panelOpen = false;
  function togglePanel(tab: InspectorTab | null) {
    const open = tab !== null && !(panelOpen && inspector.tab === tab);
    panelOpen = open;
    root.classList.toggle("has-panel", open);
    inspector.el.hidden = !open;
    if (open) {
      inspector.show(tab!);
      (inspector.el.querySelector('[role="tab"][aria-selected="true"]') as HTMLElement)?.focus();
    } else {
      router.setQuery({ panel: undefined });
      closeRevision();
      btnHistory.setAttribute("aria-expanded", "false");
      btnInspector.setAttribute("aria-expanded", "false");
    }
  }

  // ---------------- revisions & compare ----------------
  function diffView(fromSrc: string, toSrc: string, bar: HTMLElement) {
    clear(revHost);
    const a = splitFrontmatter(fromSrc).body.split("\n");
    const b = splitFrontmatter(toSrc).body.split("\n");
    const lines = diffLines(a, b);
    const body = h("div", { class: "revview__doc" });
    let changes = 0;
    for (const l of lines) {
      if (!l.text.trim() && l.op === "same") continue;
      if (l.op !== "same") changes++;
      body.append(h(l.op === "del" ? "del" : l.op === "add" ? "ins" : "p", { class: `revview__line revview__line--${l.op}${/^(:::|::|!\[|#|```|\|)/.test(l.text) ? " revview__line--syntax" : ""}` }, h("span", { class: "visually-hidden" }, l.op === "add" ? "Added: " : l.op === "del" ? "Removed: " : ""), l.text));
    }
    if (!changes) body.prepend(h("p", { class: "revview__same mono" }, "No differences in the body."));
    revHost.append(bar, body);
    revHost.hidden = false;
    richHost.hidden = true;
    sourceHost.hidden = true;
    canvas.classList.add("is-reviewing");
  }
  function showRevision(r: Revision, all: Revision[]) {
    const isCurrent = all[0]?.id === r.id;
    const bar = h(
      "div",
      { class: "revview__bar" },
      h("div", null, h("p", { class: "mono-label" }, `Version ${r.version} · ${formatDate(r.createdAt)}, ${formatTime(r.createdAt)}`), h("h2", { class: "revview__title" }, isCurrent ? "This is the current version" : "Changes since this version"), h("p", { class: "revview__key mono" }, h("span", { class: "revview__swatch revview__swatch--del" }), "only in this version  ", h("span", { class: "revview__swatch revview__swatch--add" }), "added since")),
      h(
        "div",
        { class: "revview__actions" },
        h("button", { class: "btn btn--quiet btn--sm", type: "button", on: { click: () => (inspector.clearRevision(), closeRevision()) } }, "Back to writing"),
        isCurrent ? null : h("button", { class: "btn btn--sm btn--primary", type: "button", on: { click: () => void restore(r) } }, h("span", { html: icon("restore", "icon icon--sm") }), "Restore this version"),
      ),
    );
    diffView(r.source, editor.value, bar);
  }
  function showCompare(theirs: string) {
    const bar = h(
      "div",
      { class: "revview__bar" },
      h("div", null, h("p", { class: "mono-label" }, "Conflict"), h("p", { class: "revview__title" }, "The other version compared with yours"), h("p", { class: "revview__key mono" }, h("span", { class: "revview__swatch revview__swatch--del" }), "only in the other version  ", h("span", { class: "revview__swatch revview__swatch--add" }), "only in yours")),
      h("div", { class: "revview__actions" }, h("button", { class: "btn btn--quiet btn--sm", type: "button", on: { click: () => closeRevision() } }, "Back to writing")),
    );
    diffView(theirs, editor.value, bar);
  }
  function closeRevision() {
    revHost.hidden = true;
    canvas.classList.remove("is-reviewing");
    applyMode();
  }
  async function restore(r: Revision) {
    if (!(await save.save())) return;
    const next = await api.restoreRevision(doc.id, r.id, save.version);
    doc = next;
    editor.load(next.source);
    save.version = next.version;
    syncHead();
    renderKicker();
    renderPublishBtn();
    renderSave({ kind: "saved", at: next.updatedAt });
    inspector.clearRevision();
    closeRevision();
    void inspector.renderHistory();
  }

  // ---------------- modes ----------------
  let preview: PreviewPane | null = null;
  const previewHost = h("div", { class: "ed-preview", hidden: true });
  function applyMode() {
    const isPreview = mode === "preview";
    if (mode !== "preview") editor.setMode(mode);
    root.dataset.mode = mode;
    richHost.hidden = mode !== "rich" || canvas.classList.contains("is-reviewing");
    sourceHost.hidden = mode !== "source" || canvas.classList.contains("is-reviewing");
    scroller.hidden = isPreview;
    previewHost.hidden = !isPreview;
    modes.querySelectorAll<HTMLAnchorElement>("[data-mode]").forEach((a) => (a.dataset.mode === mode ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
    modeName.textContent = mode === "rich" ? "Rich text" : mode === "source" ? "Markdown source" : "Preview";
    lnToggle.hidden = mode !== "source";
    if (isPreview) {
      preview ??= new PreviewPane(() => ({ source: editor.value, collection: doc.collection, slug }), api.resolvers(), (m.query.get("width") as PreviewWidth) || "desktop", (w) => router.setQuery({ width: w === "desktop" ? undefined : w }));
      if (!preview.el.parentElement) previewHost.append(preview.el);
      void preview.refresh();
    } else {
      syncHead();
    }
  }
  const offPrefs = onPrefs((p) => editor.source.setLineNumbers(p.lineNumbers));

  // ---------------- focus mode ----------------
  function setFocus(on: boolean) {
    focus = on;
    app.root.classList.toggle("is-focus", on);
    app.root.classList.toggle("focus-dim", on && prefs().focusDim);
    btnFocus.setAttribute("aria-pressed", String(on));
    if (on && panelOpen) togglePanel(null);
    if (on && mode === "preview") void router.navigate(`/doc/${doc.id}`);
    if (!on) btnFocus.focus();
    else editor.focus();
  }

  // ---------------- publish ----------------
  async function openPublish() {
    const dlg = new PublishDialog({
      api,
      doc: () => ({ ...doc, source: editor.value, slug }),
      ensureSaved: () => save.save(),
      fix: (c) => fix(c),
      onPublished: async () => {
        doc = await api.getDocument(doc.id);
        save.version = doc.version;
        renderKicker();
        renderPublishBtn();
        void app.refreshSidebar();
      },
    });
    await dlg.open();
  }
  function fix(c: PublishCheck) {
    if (c.where === "frontmatter") {
      if (c.field === "title") return title.focus();
      if (c.field === "description") return deck.focus();
      if (!panelOpen || inspector.tab !== "details") togglePanel("details");
      requestAnimationFrame(() => inspector.el.querySelector<HTMLElement>(`[data-field="${c.field}"] input, [data-field="${c.field}"] select, [data-field="${c.field}"] textarea`)?.focus());
      return;
    }
    // Body problems: show the line in source mode, selected.
    void router.navigate(`/doc/${doc.id}/source`).then(() => {
      if (!c.line) return;
      const ta = editor.source.textarea;
      const lines = ta.value.split("\n");
      const start = lines.slice(0, c.line - 1).join("\n").length + (c.line > 1 ? 1 : 0);
      ta.focus();
      ta.setSelectionRange(start, start + (lines[c.line - 1]?.length ?? 0));
      const lh = parseFloat(getComputedStyle(ta).lineHeight) || 24;
      ta.scrollTop = Math.max(0, (c.line - 4) * lh);
    });
  }

  // ---------------- keyboard ----------------
  const onKey = (e: KeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void save.save();
    } else if (mod && e.shiftKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      setFocus(!focus);
    } else if (mod && e.altKey && ["1", "2", "3"].includes(e.key)) {
      e.preventDefault();
      void router.navigate(`/doc/${doc.id}${e.key === "1" ? "" : e.key === "2" ? "/source" : "/preview"}`);
    } else if (mod && e.altKey && e.key.toLowerCase() === "i") {
      e.preventDefault();
      togglePanel("details");
    } else if (e.key === "Escape" && !e.defaultPrevented) {
      if (document.querySelector("dialog[open]") || (e.target as Element).closest?.(".img__pop, .fmt, [data-slash]")) return;
      if (editor.rich.slashOpen) return;
      if (focus) setFocus(false);
      else if (panelOpen && inspector.el.contains(document.activeElement)) togglePanel(null);
    }
  };
  document.addEventListener("keydown", onKey);
  const onUnload = (e: BeforeUnloadEvent) => {
    if (save.hasUnsaved) {
      e.preventDefault();
      e.returnValue = "";
    }
  };
  window.addEventListener("beforeunload", onUnload);
  const offGuard = router.beforeLeave(async (to) => {
    if (to && to.params.id === doc.id) return true;
    if (!save.hasUnsaved) return true;
    if (await save.save()) return true;
    return confirm("Your latest changes are not saved yet. Leave this document anyway?");
  });

  // ---------------- assemble ----------------
  const root = h("div", { class: "ed", "data-collection": doc.collection }, pageHeading, head, banner, h("div", { class: "ed-body" }, h("div", { class: "ed-main" }, scroller, previewHost), inspector.el), foot);
  inspector.el.hidden = true;
  syncHead();
  renderKicker();
  renderPublishBtn();
  renderCounts();
  renderSave(save.state);
  applyMode();
  const panel = m.query.get("panel") as InspectorTab | null;
  if (panel && ["details", "outline", "history"].includes(panel)) togglePanel(panel);
  requestAnimationFrame(() => {
    validateHead();
    if (mode === "rich" && !panel && !doc.title) title.focus();
  });

  return {
    el: root,
    title: doc.title || "Untitled",
    update(next) {
      const nm: ViewMode = next.params.mode === "source" ? "source" : next.params.mode === "preview" ? "preview" : "rich";
      if (nm !== mode) {
        mode = nm;
        if (canvas.classList.contains("is-reviewing")) closeRevision();
        applyMode();
        if (nm !== "preview") requestAnimationFrame(() => editor.focus());
      }
      const p = next.query.get("panel") as InspectorTab | null;
      if ((p ?? null) !== (panelOpen ? inspector.tab : null)) togglePanel(p);
      return true;
    },
    destroy() {
      void save.save();
      save.destroy();
      offGuard();
      offPrefs();
      clearTimeout(pendingRefresh);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("beforeunload", onUnload);
      app.root.classList.remove("is-focus", "focus-dim");
      editor.destroy();
    },
  };
}

function bannerEl(tone: string, ic: string, strong: string, text: string, actions: HTMLElement[]) {
  return h("div", { class: `banner banner--${tone}`, role: tone === "error" ? "alert" : "status" }, h("span", { class: "banner__icon", html: icon(ic) }), h("p", { class: "banner__text" }, h("strong", null, strong), " ", text), actions.length ? h("div", { class: "banner__actions" }, ...actions) : null);
}

export { relative };
