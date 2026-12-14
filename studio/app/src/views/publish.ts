/**
 * Publish flow. Checks first, then what changes, then an explicit confirmation; progress, success
 * and failure are reported exactly. With the Worker client this drives the real pipeline
 * (worker/src/publish.ts: image blobs, then one fast-forward commit on main); a failure states that
 * the public site is unchanged, and "Try again" resumes the same publish (never a second commit).
 * Unpublish is the same flow with one commit that deletes the file.
 */
import { mediaRefs } from "@survey-studio/render";
import type { PublishCheck, PublishPlan, PublishProgress, PublishResult, PublishStep, StudioClient, StudioDocument } from "../api/types.ts";
import { COLLECTIONS } from "../lib/collections.ts";
import { h, clear } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { plural } from "../lib/text.ts";

export interface PublishHost {
  api: StudioClient;
  doc: () => StudioDocument;
  /** Make sure the latest text is saved before planning. Resolves false if it could not be. */
  ensureSaved: () => Promise<boolean>;
  fix: (c: PublishCheck) => void;
  onPublished: () => void;
}

type Kind = "publish" | "unpublish";
interface StepDef {
  id: PublishStep;
  label: string;
  detail: string;
}

function stepsFor(kind: Kind, images: number): StepDef[] {
  if (kind === "unpublish")
    return [
      { id: "validate", label: "Check what is public", detail: "The file the studio last published" },
      { id: "commit", label: "Commit to GitHub", detail: "One commit on main that deletes the file" },
      { id: "deploy", label: "Rebuild the public site", detail: "GitHub Actions → GitHub Pages" },
    ];
  return [
    { id: "validate", label: "Check the document", detail: "Frontmatter schema, components, links" },
    { id: "render", label: "Render with the site renderer", detail: "@survey-studio/render" },
    ...(images ? [{ id: "upload" as const, label: "Send images to GitHub", detail: `${images} image${images > 1 ? "s" : ""}, web copies only` }] : []),
    { id: "commit", label: "Commit to GitHub", detail: "One commit on main" },
    { id: "deploy", label: "Rebuild the public site", detail: "GitHub Actions → GitHub Pages" },
  ];
}

export class PublishDialog {
  el: HTMLDialogElement;
  private body: HTMLElement;
  private foot: HTMLElement;
  private titleEl: HTMLElement;
  private kicker: HTMLElement;
  private plan: PublishPlan | null = null;
  private STEPS: StepDef[] = stepsFor("publish", 0);
  private poll: ReturnType<typeof setTimeout> | undefined;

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
    this.el.addEventListener("close", () => (clearTimeout(this.poll), this.el.remove()));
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
    try {
      this.plan = await this.host.api.publishPlan(d.id);
    } catch (e) {
      this.failed((e as Error).message, false);
      return;
    }
    if (d.status === "published" && d.publishedSource === d.source) this.upToDate();
    else this.review();
  }

  /** Published and unchanged: nothing to publish; offer Unpublish. */
  private upToDate() {
    const plan = this.plan!;
    const d = this.host.doc();
    this.kicker.textContent = `Published · ${COLLECTIONS[d.collection].label}`;
    this.titleEl.textContent = `“${d.title || "Untitled"}” is up to date`;
    clear(this.body);
    clear(this.foot);
    this.body.append(
      h(
        "section",
        { class: "pub__sec" },
        h("p", { class: "pub__verdict pub__verdict--ok" }, h("span", { html: icon("check") }), "The public copy matches your working copy."),
        h("p", { class: "pub__target" }, h("span", { html: icon("publish", "icon icon--sm") }), h("span", null, "Live at ", h("a", { href: plan.url, target: "_blank", rel: "noopener", "data-external": "" }, plan.url.replace("https://", "")), ", from ", h("code", null, plan.path), ".")),
      ),
    );
    this.foot.append(this.unpublishButton(), h("div", { class: "pub__actions" }, h("button", { class: "btn btn--primary", type: "button", on: { click: () => this.close() } }, "Done")));
    (this.foot.querySelector(".btn--primary") as HTMLButtonElement).focus();
  }

  private unpublishButton() {
    const d = this.host.doc();
    if (d.publishedSource === null) return h("span", null);
    return h("button", { class: "btn btn--quiet btn--danger-quiet", type: "button", on: { click: () => this.confirmUnpublish() } }, "Unpublish…");
  }

  private confirmUnpublish() {
    const d = this.host.doc();
    const plan = this.plan!;
    this.kicker.textContent = `Unpublish · ${COLLECTIONS[d.collection].label}`;
    this.titleEl.textContent = `Unpublish “${d.title || "Untitled"}”`;
    clear(this.body);
    clear(this.foot);
    this.body.append(
      h(
        "section",
        { class: "pub__sec" },
        h("p", { class: "pub__stats" }, "This removes the page from the public site. The document, its draft and its history stay here, and you can publish it again later."),
        h("p", { class: "pub__target" }, h("span", { html: icon("trash", "icon icon--sm") }), h("span", null, "Deletes the published file in one commit; ", h("span", { class: "mono" }, plan.url.replace("https://", "")), " stops working once the site rebuilds. Images only this page used are removed from the repository too; they stay in the media library.")),
      ),
    );
    const go = h("button", { class: "btn btn--danger", type: "button", on: { click: () => void this.run("unpublish") } }, "Unpublish");
    this.foot.append(h("p", { class: "pub__why" }, "Nothing changes until you confirm."), h("div", { class: "pub__actions" }, h("button", { class: "btn btn--quiet", type: "button", on: { click: () => (d.status === "published" ? this.upToDate() : this.review()) } }, "Back"), go));
    go.focus();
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
    const images = mediaRefs(d.source).length;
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
      h("p", { class: "pub__target" }, h("span", { html: icon("publish", "icon icon--sm") }), h("span", null, "Writes ", h("code", null, plan.path), images ? ` and the web copies of ${images} image${images > 1 ? "s" : ""}` : "", " in one commit. The site rebuilds and the page appears at ", h("span", { class: "mono" }, plan.url.replace("https://", "")), ".")),
    );
    this.body.append(checks, changes);

    clear(this.foot);
    const why = h("p", { class: "pub__why", id: "pub-why" }, errors.length ? "Fix the problems above to publish." : d.publishedSource ? "The current public version stays up until the update is built." : "Drafts stay private until you confirm.");
    const go = h("button", { class: "btn btn--primary", type: "button", disabled: errors.length > 0, "aria-describedby": "pub-why", on: { click: () => void this.run("publish") } }, h("span", { html: icon("publish") }), d.publishedSource ? "Publish update" : "Publish");
    this.foot.append(h("div", { class: "pub__foot-start" }, why, d.publishedSource !== null ? this.unpublishButton() : null), h("div", { class: "pub__actions" }, h("button", { class: "btn btn--quiet", type: "button", on: { click: () => this.close() } }, "Cancel"), go));
    (errors.length ? this.body.querySelector<HTMLElement>(".chk__fix") : go)?.focus();
  }

  private steps(current: PublishStep | null, failedAt?: PublishStep, progress?: PublishProgress) {
    const STEPS = this.STEPS;
    const idx = current ? STEPS.findIndex((s) => s.id === current) : STEPS.length;
    return h(
      "ol",
      { class: "steps", role: "list" },
      ...STEPS.map((s, i) => {
        const state = failedAt === s.id ? "failed" : i < idx ? "done" : i === idx ? "active" : "todo";
        const detail = s.id === "upload" && progress && state === "active" ? `${progress.done} of ${progress.total} files` : s.detail;
        return h(
          "li",
          { class: `step step--${state}`, "aria-current": state === "active" ? "step" : undefined },
          h("span", { class: "step__mark", html: state === "done" ? icon("check", "icon icon--sm") : state === "failed" ? icon("close", "icon icon--sm") : "" }),
          h("span", { class: "step__text" }, h("span", { class: "step__label" }, s.label), h("span", { class: "step__detail mono" }, detail)),
          h("span", { class: "visually-hidden" }, state === "done" ? "done" : state === "active" ? "in progress" : state === "failed" ? "failed" : "waiting"),
        );
      }),
    );
  }

  private async run(kind: Kind) {
    const d = this.host.doc();
    this.STEPS = stepsFor(kind, kind === "publish" ? mediaRefs(d.source).length : 0);
    clear(this.foot);
    clear(this.body);
    const live = h("p", { class: "visually-hidden", role: "status" });
    let current: PublishStep = "validate";
    const box = h("div", { class: "pub__progress" }, this.steps(current));
    this.body.append(h("p", { class: "pub__progress-lede" }, kind === "publish" ? "Publishing. You can keep this open; nothing on the public site changes until the commit lands." : "Unpublishing. Nothing on the public site changes until the commit lands."), box, live);
    this.foot.append(h("p", { class: "pub__why mono" }, "Working…"));
    try {
      const onStep = (s: PublishStep, p?: PublishProgress) => {
        if (s !== current) live.textContent = this.STEPS.find((x) => x.id === s)?.label ?? "";
        current = s;
        clear(box);
        box.append(this.steps(s, undefined, p));
      };
      const r = kind === "publish" ? await this.host.api.publish(d.id, onStep) : await this.host.api.unpublish(d.id, onStep);
      this.succeeded(kind, r);
    } catch (e) {
      this.failed((e as Error).message, true, current, kind);
    }
  }

  private succeeded(kind: Kind, r: PublishResult) {
    clear(this.body);
    clear(this.foot);
    const time = new Date(r.publishedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    const commit = r.commitUrl ? h("a", { href: r.commitUrl, target: "_blank", rel: "noopener", "data-external": "" }, `Commit ${r.commit}`) : h("span", null, `Commit ${r.commit}`);
    const deploy = h("p", { class: "pub__deploy mono", role: "status" });
    this.body.append(
      h(
        "div",
        { class: "pub__done", role: "status" },
        h("span", { class: "pub__done-mark", html: icon("check") }),
        h("h3", { class: "pub__done-title" }, kind === "publish" ? "Published" : "Unpublished"),
        kind === "publish"
          ? h("p", null, "Committed. The page will be live at ", h("a", { href: r.url, target: "_blank", rel: "noopener", "data-external": "" }, r.url.replace("https://", "")), " once the site rebuilds.")
          : h("p", null, h("span", { class: "mono" }, r.url.replace("https://", "")), " is removed once the site rebuilds. The draft stays here."),
        r.status === "changed" ? h("p", null, "You kept editing while it published: the newer edits are saved as unpublished changes.") : null,
        h("p", { class: "mono" }, commit, ` · ${time}`),
        deploy,
      ),
      this.steps(r.publishId ? "deploy" : null),
    );
    this.foot.append(h("span", null), h("div", { class: "pub__actions" }, h("button", { class: "btn btn--primary", type: "button", on: { click: () => this.close() } }, "Done")));
    (this.foot.querySelector("button") as HTMLButtonElement).focus();
    this.host.onPublished();
    if (r.publishId) void this.watchDeploy(r.publishId, deploy, Date.now());
  }

  /** Follow the rebuild (GitHub Actions) while the dialog is open: best effort, never blocking. */
  private async watchDeploy(publishId: string, out: HTMLElement, started: number) {
    if (!this.el.open) return;
    const run = await this.host.api.deployStatus(publishId);
    const box = this.body.querySelector(".pub__progress, .steps");
    const finish = (ok: boolean | null) => {
      const steps = this.steps(ok === true ? null : "deploy", ok === false ? "deploy" : undefined);
      box?.replaceWith(steps);
    };
    if (!run) {
      if (Date.now() - started < 60_000) {
        out.textContent = "Waiting for the rebuild to start…";
        this.poll = setTimeout(() => void this.watchDeploy(publishId, out, started), 8_000);
      } else {
        out.textContent = "The rebuild status is not available (the token may not have Actions access). The commit link shows it on GitHub.";
      }
      return;
    }
    clear(out);
    const link = run.url ? h("a", { href: run.url, target: "_blank", rel: "noopener", "data-external": "" }, "build log") : null;
    if (run.status === "completed") {
      const ok = run.conclusion === "success";
      out.append(ok ? "Site rebuilt. " : `Rebuild ${run.conclusion ?? "failed"}: the public site still shows the previous version. `, link ?? "");
      finish(ok);
      return;
    }
    out.append(run.status === "queued" ? "Rebuild queued… " : "Rebuilding the site… ", link ?? "");
    if (Date.now() - started < 15 * 60_000) this.poll = setTimeout(() => void this.watchDeploy(publishId, out, started), 10_000);
  }

  private failed(message: string, retry: boolean, at?: PublishStep, kind: Kind = "publish") {
    clear(this.body);
    clear(this.foot);
    this.body.append(
      h("div", { class: "pub__fail", role: "alert" }, h("span", { class: "pub__fail-mark", html: icon("error") }), h("div", null, h("h3", { class: "pub__fail-title" }, kind === "publish" ? "Publishing failed" : "Unpublishing failed"), h("p", null, message), h("p", { class: "pub__fail-safe" }, kind === "publish" ? "The public site is unchanged. Your draft is saved and still private." : "The page is still on the public site. Your draft is unchanged."))),
    );
    if (at) this.body.append(this.steps(at, at));
    this.foot.append(h("span", null), h("div", { class: "pub__actions" }, h("button", { class: "btn btn--quiet", type: "button", on: { click: () => this.close() } }, "Close"), retry ? h("button", { class: "btn btn--primary", type: "button", on: { click: () => void this.run(kind) } }, "Try again") : null));
  }
}
