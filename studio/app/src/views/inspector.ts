/**
 * Document inspector: Details (frontmatter per collection, slug, publication state, with
 * validation messages), Outline, and History. Closed by default while writing.
 */
import type { Node as PMNode } from "prosemirror-model";
import { MAX_LISTED_REVISIONS, type Collection, type RevisionMeta, type StudioDocument } from "../api/types.ts";
import { COLLECTIONS, validateFields, type FieldDef, type FieldIssue, type YamlValue } from "../lib/collections.ts";
import { h, clear, nextId } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { formatDate, formatTime, plural, relative } from "../lib/text.ts";
import { statusChip } from "./library.ts";

export type InspectorTab = "details" | "outline" | "history";

export interface InspectorHost {
  doc: () => StudioDocument;
  data: () => Record<string, YamlValue>;
  fmErrors: () => string[];
  slug: () => string;
  setSlug: (s: string) => void;
  setField: (k: string, v: YamlValue | undefined) => void;
  slugTaken: (s: string) => boolean;
  richDoc: () => PMNode | null;
  gotoHeading: (index: number) => void;
  loadRevisions: () => Promise<RevisionMeta[]>;
  viewRevision: (r: RevisionMeta | null, all: RevisionMeta[]) => void;
  /** Keep the current text as a named revision ("Save version"). Resolves true once saved. */
  saveVersion?: (name: string) => Promise<boolean>;
  canSaveVersion?: () => boolean;
  /** Delete the document for good, after asking. Resolves with why it was not deleted, or null. */
  deleteDoc?: () => Promise<string | null>;
  openSource: () => void;
  close: () => void;
  onTab: (t: InspectorTab) => void;
}

const REASON: Record<RevisionMeta["reason"], string> = {
  created: "Created",
  autosave: "Autosave",
  checkpoint: "Saved version",
  published: "Published",
  restored: "Restored",
  "mode-switch": "Before source edit",
  imported: "Imported",
};

export class Inspector {
  el: HTMLElement;
  private panels: Record<InspectorTab, HTMLElement>;
  private tabs: Record<InspectorTab, HTMLButtonElement>;
  tab: InspectorTab = "details";
  private issues: FieldIssue[] = [];
  private selectedRev: string | null = null;

  constructor(private host: InspectorHost) {
    const mk = (t: InspectorTab, label: string) =>
      h("button", { class: "insp__tab", type: "button", role: "tab", id: `insp-tab-${t}`, "aria-controls": `insp-panel-${t}`, "aria-selected": "false", tabindex: "-1", on: { click: () => this.show(t) } }, label);
    this.tabs = { details: mk("details", "Details"), outline: mk("outline", "Outline"), history: mk("history", "History") };
    const panel = (t: InspectorTab) => h("div", { class: "insp__panel", role: "tabpanel", id: `insp-panel-${t}`, "aria-labelledby": `insp-tab-${t}`, tabindex: "0", hidden: true });
    this.panels = { details: panel("details"), outline: panel("outline"), history: panel("history") };
    const list = h("div", { class: "insp__tabs", role: "tablist", "aria-label": "Inspector" }, this.tabs.details, this.tabs.outline, this.tabs.history);
    list.addEventListener("keydown", (e) => {
      const order: InspectorTab[] = ["details", "outline", "history"];
      const i = order.indexOf(this.tab);
      const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      this.show(order[(i + d + 3) % 3]);
      this.tabs[this.tab].focus();
    });
    this.el = h(
      "aside",
      { class: "insp", "aria-label": "Document inspector" },
      h("div", { class: "insp__head" }, list, h("button", { class: "icon-btn", type: "button", "aria-label": "Close inspector", title: "Close (Esc)", html: icon("close"), on: { click: () => host.close() } })),
      this.panels.details,
      this.panels.outline,
      this.panels.history,
    );
  }

  show(t: InspectorTab) {
    this.tab = t;
    for (const k of Object.keys(this.tabs) as InspectorTab[]) {
      this.tabs[k].setAttribute("aria-selected", String(k === t));
      this.tabs[k].tabIndex = k === t ? 0 : -1;
      this.panels[k].hidden = k !== t;
    }
    this.host.onTab(t);
    if (t === "details") this.renderDetails();
    if (t === "outline") this.renderOutline();
    if (t === "history") void this.renderHistory();
  }

  refresh() {
    if (this.tab === "details") this.updateIssues();
    if (this.tab === "outline") this.renderOutline();
  }

  // ---------------- details ----------------

  private fieldIssues(): FieldIssue[] {
    const d = this.host.doc();
    const slug = this.host.slug();
    return validateFields(d.collection, this.host.data(), { slug, slugTaken: this.host.slugTaken(slug), published: d.publishedSource !== null, publishedSlug: d.publishedSource !== null ? d.slug : undefined });
  }

  renderDetails() {
    const p = this.panels.details;
    clear(p);
    const d = this.host.doc();
    const def = COLLECTIONS[d.collection];
    const data = this.host.data();
    const errs = this.host.fmErrors();

    p.append(
      h(
        "section",
        { class: "insp__sec insp__pub" },
        h("div", { class: "insp__pub-row" }, statusChip(d.status), h("span", { class: "mono" }, def.singular)),
        h(
          "p",
          { class: "insp__pub-text" },
          d.status === "draft" ? "Private. Only you can see this draft." : d.status === "changed" ? `The public copy is from ${formatDate(d.publishedAt!)}. Your changes are private until you update it.` : `Public since ${formatDate(d.publishedAt!)}.`,
        ),
        d.publishedSource !== null ? h("a", { class: "link-arrow insp__live", href: `https://alanjones.dev${def.urlPrefix}${d.slug}${def.urlPrefix.endsWith("#") ? "" : "/"}`, target: "_blank", rel: "noopener", "data-external": "" }, "View on alanjones.dev", h("span", { html: icon("arrowUpRight", "icon icon--sm") }), h("span", { class: "visually-hidden" }, "(opens in a new tab)")) : null,
      ),
    );
    if (errs.length)
      p.append(
        h(
          "div",
          { class: "insp__alert", role: "alert" },
          h("span", { html: icon("error", "icon icon--sm") }),
          h("div", null, h("strong", null, "The frontmatter could not be read."), h("p", null, errs.join(" ")), h("button", { class: "btn btn--sm", type: "button", on: { click: () => this.host.openSource() } }, "Open source mode")),
        ),
      );

    const sec = h("section", { class: "insp__sec insp__fields" });
    // slug
    const slugId = nextId("f");
    const slug = h("input", { id: slugId, class: "input input--mono", value: this.host.slug(), spellcheck: "false", autocapitalize: "off", "aria-describedby": `${slugId}-msg ${slugId}-hint` });
    slug.addEventListener("input", () => {
      this.host.setSlug(slug.value.trim());
      this.updateIssues();
    });
    sec.append(
      h(
        "div",
        { class: "field", "data-field": "slug" },
        h("label", { class: "field__label", for: slugId }, "Slug"),
        h("div", { class: "input-affix" }, h("span", { class: "input-affix__pre mono", "aria-hidden": "true" }, def.urlPrefix), slug),
        h("p", { class: "field__hint", id: `${slugId}-hint` }, `Writes ${def.dir}/${this.host.slug() || "…"}.md`),
        h("div", { class: "field__msgs", id: `${slugId}-msg`, "aria-live": "polite" }),
      ),
    );
    for (const f of def.fields) {
      if (f.canvas) continue;
      sec.append(this.fieldEl(f, data[f.key], d.collection));
    }
    p.append(sec);
    p.append(
      h(
        "section",
        { class: "insp__sec insp__facts" },
        h("dl", null, h("div", null, h("dt", { class: "mono-label" }, "Created"), h("dd", { class: "mono" }, formatDate(d.createdAt))), h("div", null, h("dt", { class: "mono-label" }, "Last saved"), h("dd", { class: "mono" }, `${formatDate(d.updatedAt)}, ${formatTime(d.updatedAt)}`)), h("div", null, h("dt", { class: "mono-label" }, "Words"), h("dd", { class: "mono" }, d.words.toLocaleString("en-GB")))),
      ),
    );
    if (this.host.deleteDoc) p.append(this.deleteSection(d));
    this.updateIssues();
  }

  /** Delete: only while the document is not on the public site (unpublish first). */
  private deleteSection(d: StudioDocument) {
    const msg = h("p", { class: "insp__delete-msg", role: "alert" });
    if (d.publishedSource !== null)
      return h("section", { class: "insp__sec insp__delete" }, h("p", { class: "insp__delete-text" }, "To delete this, unpublish it first (Publish, then Unpublish). The draft can be deleted once it is off the public site."));
    const btn = h("button", { class: "btn btn--quiet btn--sm btn--danger-quiet", type: "button" }, "Delete draft…") as HTMLButtonElement;
    btn.addEventListener("click", async () => {
      msg.textContent = "";
      btn.disabled = true;
      try {
        const why = await this.host.deleteDoc!();
        if (why) msg.textContent = why;
      } finally {
        btn.disabled = false;
      }
    });
    return h("section", { class: "insp__sec insp__delete" }, h("p", { class: "insp__delete-text" }, "Removes this draft and its history from the studio for good."), btn, msg);
  }

  private fieldEl(f: FieldDef, v: YamlValue | undefined, _c: Collection) {
    const id = nextId("f");
    const msg = h("div", { class: "field__msgs", id: `${id}-msg`, "aria-live": "polite" });
    const hint = f.hint ? h("p", { class: "field__hint", id: `${id}-hint` }, f.hint) : null;
    const described = `${id}-msg${hint ? ` ${id}-hint` : ""}`;
    const wrap = (control: Node, label = true) => h("div", { class: `field field--${f.kind}`, "data-field": f.key }, label ? h("label", { class: "field__label", for: id }, f.label, f.required ? h("span", { class: "field__req", "aria-hidden": "true" }, " *") : null) : null, control, hint, msg);
    if (f.sourceOnly) {
      const summary = v === undefined ? "Not set" : Array.isArray(v) ? plural(v.length, "item") : typeof v === "object" && v ? plural(Object.keys(v).length, "field") : String(v);
      return h(
        "div",
        { class: "field field--source", "data-field": f.key },
        h("span", { class: "field__label" }, f.label),
        h("div", { class: "field__source" }, h("span", { class: "mono" }, summary), h("button", { class: "btn btn--quiet btn--sm", type: "button", on: { click: () => this.host.openSource() } }, "Edit in source")),
        hint,
      );
    }
    switch (f.kind) {
      case "boolean": {
        const box = h("input", { id, type: "checkbox", checked: v === true, "aria-describedby": described, on: { change: () => this.host.setField(f.key, box.checked ? true : f.key === "published" ? false : undefined) } });
        return h("div", { class: "field field--boolean", "data-field": f.key }, h("label", { class: "check", for: id }, box, h("span", null, f.label)), hint, msg);
      }
      case "enum": {
        const sel = h("select", { id, class: "select", "aria-describedby": described }, h("option", { value: "" }, "—"), ...f.options!.map((o) => h("option", { value: o, selected: v === o }, o)));
        sel.addEventListener("change", () => this.host.setField(f.key, sel.value || undefined));
        return wrap(sel);
      }
      case "date": {
        const inp = h("input", { id, class: "input input--mono", type: "date", value: typeof v === "string" ? v : "", "aria-describedby": described });
        inp.addEventListener("change", () => this.host.setField(f.key, inp.value || undefined));
        return wrap(inp);
      }
      case "number": {
        const inp = h("input", { id, class: "input input--mono", type: "number", value: typeof v === "number" ? String(v) : "", "aria-describedby": described });
        inp.addEventListener("change", () => this.host.setField(f.key, inp.value === "" ? undefined : Number(inp.value)));
        return wrap(inp);
      }
      case "tags":
        return wrap(this.tagsEl(id, f, Array.isArray(v) ? v.map(String) : [], described));
      case "textarea": {
        const ta = h("textarea", { id, class: "textarea", rows: 3, "aria-describedby": described }, typeof v === "string" ? v : "");
        ta.addEventListener("input", () => this.host.setField(f.key, ta.value));
        return wrap(ta);
      }
      default: {
        const inp = h("input", { id, class: "input", value: v === undefined || v === null ? "" : String(v), "aria-describedby": described });
        inp.addEventListener("input", () => this.host.setField(f.key, inp.value === "" ? undefined : inp.value));
        return wrap(inp);
      }
    }
  }

  private tagsEl(id: string, f: FieldDef, tags: string[], described: string) {
    const list = h("ul", { class: "tags__list", role: "list" });
    const input = h("input", { id, class: "tags__input", placeholder: tags.length ? "Add tag" : "Add a tag", autocomplete: "off", "aria-describedby": described });
    const commit = () => this.host.setField(f.key, [...tags]);
    const render = () => {
      clear(list);
      tags.forEach((t, i) =>
        list.append(
          h("li", { class: "tag" }, h("span", null, t), h("button", { class: "tag__x", type: "button", "aria-label": `Remove tag ${t}`, html: icon("close", "icon icon--sm"), on: { click: () => (tags.splice(i, 1), render(), commit(), input.focus()) } })),
        ),
      );
    };
    input.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === ",") && input.value.trim()) {
        e.preventDefault();
        const t = input.value.trim().replace(/,$/, "");
        if (!tags.includes(t)) tags.push(t);
        input.value = "";
        render();
        commit();
      } else if (e.key === "Backspace" && !input.value && tags.length) {
        tags.pop();
        render();
        commit();
      }
    });
    render();
    return h("div", { class: "tags", on: { click: (e: Event) => (e.target as Element).closest("button") || input.focus() } }, list, input);
  }

  updateIssues() {
    this.issues = this.fieldIssues();
    const p = this.panels.details;
    p.querySelectorAll<HTMLElement>("[data-field]").forEach((f) => {
      const key = f.dataset.field!;
      const mine = this.issues.filter((i) => i.field === key);
      const box = f.querySelector(".field__msgs");
      if (!box) return;
      clear(box);
      for (const i of mine) box.append(h("p", { class: `field__msg field__msg--${i.level}` }, h("span", { html: icon(i.level === "error" ? "error" : "warning") }), i.message));
      f.querySelector<HTMLElement>("input:not([type=checkbox]), select, textarea")?.setAttribute("aria-invalid", String(mine.some((i) => i.level === "error")));
    });
  }

  get currentIssues() {
    return this.issues;
  }

  // ---------------- outline ----------------

  renderOutline() {
    const p = this.panels.outline;
    clear(p);
    const doc = this.host.richDoc();
    const heads: { depth: number; text: string }[] = [];
    doc?.forEach((n) => {
      if (n.type.name === "heading") heads.push({ depth: n.attrs.depth, text: n.textContent });
    });
    if (!heads.length) {
      p.append(h("p", { class: "insp__none" }, "No headings yet. Type ## and a space to start a section."));
      return;
    }
    p.append(h("ol", { class: "outline", role: "list" }, ...heads.map((hd, i) => h("li", { class: `outline__item outline__item--h${hd.depth}` }, h("button", { type: "button", class: "outline__link", on: { click: () => this.host.gotoHeading(i) } }, hd.text || "Untitled section")))));
  }

  // ---------------- history ----------------

  async renderHistory() {
    const p = this.panels.history;
    clear(p);
    p.append(h("p", { class: "insp__none mono" }, "Loading history…"));
    let revs: RevisionMeta[];
    try {
      revs = await this.host.loadRevisions();
    } catch (e) {
      clear(p);
      p.append(h("p", { class: "insp__none" }, `History is not available right now: ${(e as Error).message}`), h("button", { class: "btn btn--sm", type: "button", on: { click: () => void this.renderHistory() } }, "Try again"));
      return;
    }
    clear(p);
    if (this.host.saveVersion) p.append(this.saveVersionForm());
    p.append(h("p", { class: "insp__lede" }, "The studio keeps the last text of every ten minutes of writing, every saved version and every publish. Restoring adds a new version; it never deletes later history."));
    const byDay = new Map<string, RevisionMeta[]>();
    for (const r of revs) {
      const k = new Date(r.createdAt).toDateString();
      byDay.set(k, [...(byDay.get(k) ?? []), r]);
    }
    const list = h("div", { class: "hist" });
    let first = true;
    for (const [day, rs] of byDay) {
      const label = relative(rs[0].createdAt) === "yesterday" ? "Yesterday" : new Date(day).toDateString() === new Date().toDateString() ? "Today" : formatDate(rs[0].createdAt);
      const ol = h("ol", { class: "hist__list", role: "list" });
      rs.forEach((r) => {
        const idx = revs.indexOf(r);
        const prev = revs[idx + 1];
        const delta = prev ? r.words - prev.words : r.words;
        const isCurrent = first && idx === 0;
        const btn = h(
          "button",
          { class: "hist__item", type: "button", "aria-pressed": String(this.selectedRev === r.id), "data-rev": r.id, on: { click: () => this.select(r, revs) } },
          h("span", { class: `hist__dot hist__dot--${r.reason}`, "aria-hidden": "true" }),
          h("span", { class: "hist__main" }, h("span", { class: "hist__time mono" }, formatTime(r.createdAt)), h("span", { class: "hist__reason" }, isCurrent ? `${REASON[r.reason]} · current` : REASON[r.reason]), r.note ? h("span", { class: "hist__note" }, r.note) : null),
          h("span", { class: `hist__delta mono${delta > 0 ? " is-up" : delta < 0 ? " is-down" : ""}` }, delta === 0 ? "±0" : `${delta > 0 ? "+" : "−"}${Math.abs(delta)}`, h("span", { class: "visually-hidden" }, " words")),
        );
        ol.append(h("li", null, btn));
      });
      list.append(h("section", { class: "hist__day" }, h("h2", { class: "hist__day-label mono-label" }, label), ol));
      first = false;
    }
    p.append(list);
    // The server lists at most MAX_LISTED_REVISIONS; never let a cut list look complete (M7).
    if (revs.length >= MAX_LISTED_REVISIONS) p.append(h("p", { class: "insp__none", "data-truncated": "" }, `Showing the newest ${revs.length.toLocaleString("en-GB")} versions. Older ones are kept, and are in the full backup (Backups, JSON with history).`));
  }

  private saveVersionForm() {
    const id = nextId("savever");
    const input = h("input", { class: "input input--sm", id, type: "text", maxlength: 120, placeholder: "Name (optional)", autocomplete: "off" });
    const btn = h("button", { class: "btn btn--sm", type: "submit" }, "Save version");
    const msg = h("p", { class: "field__hint", "aria-live": "polite" });
    const form = h(
      "form",
      { class: "savever", on: { submit: (e: Event) => void submit(e) } },
      h("label", { class: "field__label", for: id }, "Keep this version"),
      h("div", { class: "savever__row" }, input, btn),
      msg,
    );
    const submit = async (e: Event) => {
      e.preventDefault();
      if (this.host.canSaveVersion && !this.host.canSaveVersion()) return;
      btn.disabled = true;
      msg.textContent = "Saving…";
      const ok = await this.host.saveVersion!(input.value.trim());
      btn.disabled = false;
      msg.textContent = ok ? "" : "Not saved yet. Your text is safe on this device; try again when the studio is reachable.";
      if (ok) {
        input.value = "";
        void this.renderHistory();
      }
    };
    return form;
  }

  private select(r: RevisionMeta, all: RevisionMeta[]) {
    this.selectedRev = this.selectedRev === r.id ? null : r.id;
    this.panels.history.querySelectorAll<HTMLButtonElement>("[data-rev]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.rev === this.selectedRev)));
    this.host.viewRevision(this.selectedRev ? r : null, all);
  }

  clearRevision() {
    this.selectedRev = null;
    this.panels.history.querySelectorAll<HTMLButtonElement>("[data-rev]").forEach((b) => b.setAttribute("aria-pressed", "false"));
  }
}
