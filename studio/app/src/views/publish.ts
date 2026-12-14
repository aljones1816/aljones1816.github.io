/**
 * Publish flow (design stage: the fake API stands in for the GitHub commit). Checks first, then
 * what changes, then an explicit confirmation; progress, success and failure are reported
 * exactly. A failure states that the public site is unchanged.
 */
import type { FakeApi } from "../api/fake.ts";
import type { PublishCheck, PublishPlan, PublishStep, StudioDocument } from "../api/types.ts";
import { COLLECTIONS } from "../lib/collections.ts";
import { h, clear } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { plural } from "../lib/text.ts";

export interface PublishHost {
  api: FakeApi;
  doc: () => StudioDocument;
  /** Make sure the latest text is saved before planning. Resolves false if it could not be. */
  ensureSaved: () => Promise<boolean>;
  fix: (c: PublishCheck) => void;
  onPublished: () => void;
}

const STEPS: { id: PublishStep; label: string; detail: string }[] = [
  { id: "validate", label: "Check the document", detail: "Frontmatter schema, components, links" },
  { id: "render", label: "Render with the site renderer", detail: "@survey-studio/render" },
  { id: "commit", label: "Commit to GitHub", detail: "One commit on main" },
  { id: "deploy", label: "Rebuild the public site", detail: "Static build on Cloudflare" },
];

export class PublishDialog {
  el: HTMLDialogElement;
  private body: HTMLElement;
  private foot: HTMLElement;
  private titleEl: HTMLElement;
  private kicker: HTMLElement;
  private plan: PublishPlan | null = null;

  constructor(private host: PublishHost) {
    this.titleEl = h("h2", { class: "pub__title", id: "pub-title" });
    this.kicker = h("p", { class: "mono-label" });
    this.body = h("div", { class: "pub__body" });
    this.foot = h("div", { class: "pub__foot" });
    this.el = h(
      "dialog",
      { class: "dialog pub", "aria-labelledby": "pub-title" },
      h("header", { class: "pub__head" }, h("div", null, this.kicker, this.titleEl), h("button", { class: "icon-btn", type: "button", "aria-label": "Close", html: icon("close"), on: { click: () => this.close() } })),
      this.body,
      this.foot,
    );
    this.el.addEventListener("close", () => this.el.remove());
  }

  async open() {
    document.body.append(this.el);
    this.el.showModal();
    const d = this.host.doc();
    const first = d.publishedSource === null;
    this.kicker.textContent = `${first ? "Publish" : "Update"} · ${COLLECTIONS[d.collection].label}`;
    this.titleEl.textContent = `${first ? "Publish" : "Update"} “${d.title || "Untitled"}”`;
    this.loading("Saving your latest changes…");
    const saved = await this.host.ensureSaved();
    if (!saved) {
      this.failed("Your latest changes are not saved yet, so they cannot be published. Check the save status in the header and try again.", false);
      return;
    }
    this.loading("Checking the document…");
    this.plan = await this.host.api.publishPlan(d.id);
    this.review();
  }

  close() {
    if (this.el.open) this.el.close();
  }

  private loading(text: string) {
    clear(this.body);
    clear(this.foot);
    this.body.append(h("p", { class: "pub__loading mono", role: "status" }, h("span", { class: "pulse", "aria-hidden": "true" }), text));
  }

  private review() {
    const plan = this.plan!;
    const d = this.host.doc();
    const errors = plan.checks.filter((c) => c.level === "error");
    const warnings = plan.checks.filter((c) => c.level === "warning");
    clear(this.body);

    // ---- checklist ----
    const summary = errors.length
      ? h("p", { class: "pub__verdict pub__verdict--error" }, h("span", { html: icon("error") }), `${plural(errors.length, "problem")} must be fixed before publishing.`)
      : h("p", { class: "pub__verdict pub__verdict--ok" }, h("span", { html: icon("check") }), warnings.length ? `Ready to publish, with ${plural(warnings.length, "warning")}.` : "Ready to publish. Everything checks out.");
    const item = (c: PublishCheck) =>
      h(
        "li",
        { class: `chk chk--${c.level}` },
        h("span", { class: "chk__icon", html: icon(c.level === "error" ? "error" : "warning") }),
        h("span", { class: "chk__text" }, h("span", { class: "visually-hidden" }, c.level === "error" ? "Error: " : "Warning: "), c.message, h("span", { class: "chk__where mono" }, c.where === "frontmatter" ? `Details · ${c.field ?? "frontmatter"}` : `Body${c.line ? ` · line ${c.line}` : ""}`)),
        h("button", { class: "btn btn--quiet btn--sm chk__fix", type: "button", on: { click: () => (this.close(), this.host.fix(c)) } }, "Show"),
      );
    const checks = h(
      "section",
      { class: "pub__sec", "aria-labelledby": "pub-checks" },
      h("h3", { class: "pub__h mono-label", id: "pub-checks" }, "Checks"),
      summary,
      plan.checks.length ? h("ul", { class: "chk-list", role: "list" }, ...errors.map(item), ...warnings.map(item)) : null,
    );

    // ---- diff ----
    const df = plan.diff;
    const wd = df.wordsAfter - df.wordsBefore;
    const stats = df.firstPublish
      ? [`${plural(df.wordsAfter, "word")}`, "first publication"]
      : [df.blocksAdded ? `${df.blocksAdded} added` : "", df.blocksChanged ? `${df.blocksChanged} changed` : "", df.blocksRemoved ? `${df.blocksRemoved} removed` : "", `${wd >= 0 ? "+" : "−"}${Math.abs(wd).toLocaleString("en-GB")} words`].filter(Boolean);
    const hunks = h("div", { class: "diff", tabindex: "0", role: "region", "aria-label": "Markdown diff" }, ...df.hunks.slice(0, 12).map((hk) => h("div", { class: "diff__hunk" }, ...hk.map((l) => h("div", { class: `diff__line diff__line--${l.op}` }, h("span", { class: "diff__sign", "aria-hidden": "true" }, l.op === "add" ? "+" : l.op === "del" ? "−" : " "), h("span", { class: "visually-hidden" }, l.op === "add" ? "Added: " : l.op === "del" ? "Removed: " : ""), l.text || " ")))));
    const changes = h(
      "section",
      { class: "pub__sec", "aria-labelledby": "pub-diff" },
      h("h3", { class: "pub__h mono-label", id: "pub-diff" }, "What changes"),
      h("p", { class: "pub__stats" }, df.firstPublish ? "New on the site. " : "Blocks: ", h("span", { class: "mono" }, stats.join(" · "))),
      df.fields.length ? h("dl", { class: "pub__fields" }, ...df.fields.map((f) => h("div", null, h("dt", { class: "mono" }, f.key), h("dd", null, f.before !== null ? h("del", null, f.before) : null, f.before !== null && f.after !== null ? " → " : null, f.after !== null ? h("ins", null, f.after) : h("em", null, "removed"))))) : null,
      df.hunks.length && !df.firstPublish ? h("details", { class: "pub__details" }, h("summary", null, `Show the Markdown diff (${plural(df.hunks.length, "change")})`), hunks) : null,
      h("p", { class: "pub__target" }, h("span", { html: icon("publish", "icon icon--sm") }), h("span", null, "Writes ", h("code", null, plan.path), " in one commit. The site rebuilds and the page appears at ", h("span", { class: "mono" }, plan.url.replace("https://", "")), ".")),
    );
    this.body.append(checks, changes);

    clear(this.foot);
    const why = h("p", { class: "pub__why", id: "pub-why" }, errors.length ? "Fix the problems above to publish." : d.publishedSource ? "The current public version stays up until the update is built." : "Drafts stay private until you confirm.");
    const go = h("button", { class: "btn btn--primary", type: "button", disabled: errors.length > 0, "aria-describedby": "pub-why", on: { click: () => void this.run() } }, h("span", { html: icon("publish") }), d.publishedSource ? "Publish update" : "Publish");
    this.foot.append(why, h("div", { class: "pub__actions" }, h("button", { class: "btn btn--quiet", type: "button", on: { click: () => this.close() } }, "Cancel"), go));
    (errors.length ? this.body.querySelector<HTMLElement>(".chk__fix") : go)?.focus();
  }

  private steps(current: PublishStep | null, failedAt?: PublishStep) {
    const idx = current ? STEPS.findIndex((s) => s.id === current) : STEPS.length;
    return h(
      "ol",
      { class: "steps", role: "list" },
      ...STEPS.map((s, i) => {
        const state = failedAt === s.id ? "failed" : i < idx ? "done" : i === idx ? "active" : "todo";
        return h(
          "li",
          { class: `step step--${state}`, "aria-current": state === "active" ? "step" : undefined },
          h("span", { class: "step__mark", html: state === "done" ? icon("check", "icon icon--sm") : state === "failed" ? icon("close", "icon icon--sm") : "" }),
          h("span", { class: "step__text" }, h("span", { class: "step__label" }, s.label), h("span", { class: "step__detail mono" }, s.detail)),
          h("span", { class: "visually-hidden" }, state === "done" ? "done" : state === "active" ? "in progress" : state === "failed" ? "failed" : "waiting"),
        );
      }),
    );
  }

  private async run() {
    const d = this.host.doc();
    clear(this.foot);
    clear(this.body);
    const live = h("p", { class: "visually-hidden", role: "status" });
    let current: PublishStep = "validate";
    const box = h("div", { class: "pub__progress" }, this.steps(current));
    this.body.append(h("p", { class: "pub__progress-lede" }, "Publishing. You can keep this open; nothing on the public site changes until the last step finishes."), box, live);
    this.foot.append(h("p", { class: "pub__why mono" }, "Working…"));
    try {
      const r = await this.host.api.publish(d.id, (s) => {
        current = s;
        clear(box);
        box.append(this.steps(s));
        live.textContent = STEPS.find((x) => x.id === s)!.label;
      });
      clear(this.body);
      clear(this.foot);
      this.body.append(
        h(
          "div",
          { class: "pub__done", role: "status" },
          h("span", { class: "pub__done-mark", html: icon("check") }),
          h("h3", { class: "pub__done-title" }, "Published"),
          h("p", null, "The page is live at ", h("a", { href: r.url, target: "_blank", rel: "noopener", "data-external": "" }, r.url.replace("https://", "")), "."),
          h("p", { class: "mono" }, `Commit ${r.commit} · ${new Date(r.publishedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`),
        ),
        this.steps(null),
      );
      this.foot.append(h("span", null), h("div", { class: "pub__actions" }, h("button", { class: "btn btn--primary", type: "button", on: { click: () => this.close() } }, "Done")));
      (this.foot.querySelector("button") as HTMLButtonElement).focus();
      this.host.onPublished();
    } catch (e) {
      this.failed((e as Error).message, true, current);
    }
  }

  private failed(message: string, retry: boolean, at?: PublishStep) {
    clear(this.body);
    clear(this.foot);
    this.body.append(
      h("div", { class: "pub__fail", role: "alert" }, h("span", { class: "pub__fail-mark", html: icon("error") }), h("div", null, h("h3", { class: "pub__fail-title" }, "Publishing failed"), h("p", null, message), h("p", { class: "pub__fail-safe" }, "The public site is unchanged. Your draft is saved and still private."))),
    );
    if (at) this.body.append(this.steps(at, at));
    this.foot.append(h("span", null), h("div", { class: "pub__actions" }, h("button", { class: "btn btn--quiet", type: "button", on: { click: () => this.close() } }, "Close"), retry ? h("button", { class: "btn btn--primary", type: "button", on: { click: () => void this.run() } }, "Try again") : null));
  }
}
