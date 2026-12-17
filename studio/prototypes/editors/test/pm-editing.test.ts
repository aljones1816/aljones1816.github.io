import { describe, it, expect, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { splitFrontmatter, validate, parseMarkdown } from "@survey-studio/render";
import { TextSelection } from "prosemirror-state";
import { PMStudioEditor } from "../src/pm/modes.ts";
import { SLASH_ITEMS, insertMarkdownBlock } from "../src/pm/editor.ts";
import { REPO, lineDiff } from "./corpus.ts";

const NOTE = splitFrontmatter(fs.readFileSync(path.join(REPO, "fixtures/content/notes/make-retries-safe.md"), "utf8")).body;

function mount(body = NOTE) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.append(host);
  return new PMStudioEditor(host, body, { debounce: 0 });
}
/** Position just inside the end of the n-th top-level textblock whose text includes `needle`. */
function posIn(ed: PMStudioEditor, needle: string) {
  let found = -1;
  ed.rich.view.state.doc.descendants((n, pos) => {
    if (found < 0 && n.isTextblock && n.textContent.includes(needle)) found = pos + 1 + n.textContent.indexOf(needle) + needle.length;
    return found < 0;
  });
  if (found < 0) throw new Error("not found: " + needle);
  return found;
}
function typeAt(ed: PMStudioEditor, pos: number, text: string) {
  const v = ed.rich.view;
  v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, pos)).insertText(text));
}
function sourceInput(ed: PMStudioEditor, value: string) {
  const ta = ed.source.textarea;
  ta.dispatchEvent(new Event("beforeinput"));
  ta.value = value;
  ta.dispatchEvent(new Event("input"));
}

describe("direct ProseMirror editing", () => {
  it("files exist", () => expect(NOTE.length).toBeGreaterThan(1000));

  it("an edit re-serializes only the edited block", () => {
    const ed = mount();
    const word = parseMarkdown(NOTE).children![1].children![0].value!.slice(0, 12);
    typeAt(ed, posIn(ed, word), " EDITED");
    const out = ed.markdown;
    const d = lineDiff(NOTE, out);
    expect(d.length).toBe(1);
    expect(d[0].b).toContain("EDITED");
  });

  it("undo/redo spans rich -> source -> rich", () => {
    const ed = mount();
    const word = parseMarkdown(NOTE).children![1].children![0].value!.slice(0, 12);
    typeAt(ed, posIn(ed, word), " RICH1");
    const afterRich = ed.markdown;
    ed.setMode("source");
    expect(ed.source.value).toBe(afterRich);
    sourceInput(ed, ed.source.value.replace("RICH1", "RICH1 SOURCE2"));
    const afterSource = ed.source.value;
    ed.setMode("rich");
    expect(ed.markdown).toBe(afterSource);
    // undo in rich mode: first the source edit, then the rich edit
    expect(ed.undo()).toBe(true);
    expect(ed.markdown).toBe(afterRich);
    expect(ed.undo()).toBe(true);
    expect(ed.markdown).toBe(NOTE);
    expect(ed.redo()).toBe(true);
    expect(ed.markdown).toBe(afterRich);
    expect(ed.redo()).toBe(true);
    expect(ed.markdown).toBe(afterSource);
    // and back in source mode, undo walks the same history
    ed.setMode("source");
    expect(ed.undo()).toBe(true);
    expect(ed.source.value).toBe(afterRich);
    expect(ed.undo()).toBe(true);
    expect(ed.source.value).toBe(NOTE);
    ed.setMode("rich");
    expect(ed.markdown).toBe(NOTE);
  });

  it("source-mode edits are applied as a minimal transaction", () => {
    const ed = mount();
    const before = ed.rich.view.state.doc;
    ed.setMode("source");
    sourceInput(ed, ed.source.value.replace(/\n$/, "\n\nA new closing paragraph.\n"));
    ed.setMode("rich");
    const after = ed.rich.view.state.doc;
    expect(after.childCount).toBe(before.childCount + 1);
    for (let i = 0; i < before.childCount - 1; i++) expect(after.child(i)).toBe(before.child(i)); // identity: untouched
  });

  for (const item of SLASH_ITEMS) {
    it(`slash insert: ${item.id} produces valid Markdown`, () => {
      const ed = mount("First paragraph.\n\n/\n\nLast paragraph.\n");
      insertMarkdownBlock(ed.rich.view, item.markdown, posIn(ed, "/"), posIn(ed, "/"));
      const out = ed.markdown;
      expect(out.startsWith("First paragraph.\n\n")).toBe(true);
      expect(out.endsWith("Last paragraph.\n")).toBe(true);
      expect(out).not.toContain("\n/\n");
      const errs = validate(out, { project: () => ({ title: "P", href: "/p" }), article: () => ({ title: "A", href: "/a" }), terrain: () => ({ title: "T" }) }).filter((d) => d.severity === "error");
      expect(errs).toEqual([]);
    });
  }

  it("slash menu opens on '/', filters, and inserts with Enter", () => {
    const ed = mount("Para.\n\n/pul\n");
    const v = ed.rich.view;
    typeAt(ed, posIn(ed, "/pul"), "l");
    const menu = document.querySelector(".slash-menu")!;
    expect(menu).toBeTruthy();
    expect([...menu.querySelectorAll("[role=option]")].map((e) => (e as HTMLElement).dataset.id)).toEqual(["pullquote"]);
    v.someProp("handleKeyDown", (f) => f(v, new KeyboardEvent("keydown", { key: "Enter" })));
    expect(ed.markdown).toBe("Para.\n\n:::pullquote\nThe quotation.\n:::\n");
    expect(document.querySelector(".slash-menu")).toBeNull();
  });

  it("figure node view: layout control rewrites only the directive attributes", () => {
    const body = "Intro.\n\n:::figure\n![Alt text](/media/x.jpg)\n\nA caption.\n:::\n";
    const ed = mount(body);
    const fig = document.querySelector(".pm-directive--figure")!;
    expect(fig).toBeTruthy();
    expect(fig.querySelector(".pm-directive__content img, .pm-directive__content p")).toBeTruthy();
    (fig.querySelector('[data-layout="wide"]') as HTMLButtonElement).click();
    expect(ed.markdown).toBe("Intro.\n\n:::figure{layout=wide}\n![Alt text](/media/x.jpg)\n\nA caption.\n:::\n");
    ed.undo();
    expect(ed.markdown).toBe(body);
  });

  it("pull quote node view: attribution field sets cite", () => {
    const ed = mount(":::pullquote\nWords.\n:::\n");
    const input = document.querySelector(".pm-directive--pullquote input") as HTMLInputElement;
    input.value = "A. Person";
    input.dispatchEvent(new Event("change"));
    expect(ed.markdown).toBe(':::pullquote{cite="A. Person"}\nWords.\n:::\n');
  });

  it("unknown directives and raw HTML stay in the document untouched", () => {
    const body = ':::unknown-widget{foo=bar}\nInner **text**.\n:::\n\n::mystery-embed{x=1}\n\n<div class="x">raw</div>\n';
    const ed = mount(body);
    expect(document.querySelector(".pm-directive--unknown")).toBeTruthy();
    typeAt(ed, posIn(ed, "Inner "), "more ");
    expect(ed.markdown).toBe(':::unknown-widget{foo=bar}\nInner more **text**.\n:::\n\n::mystery-embed{x=1}\n\n<div class="x">raw</div>\n');
  });

  it("deleting the paragraph between two lists does not merge them", () => {
    const ed = mount("- a\n- b\n\nPara.\n\n- c\n");
    const v = ed.rich.view;
    const first = v.state.doc.child(0).nodeSize;
    v.dispatch(v.state.tr.delete(first, first + v.state.doc.child(1).nodeSize));
    const out = ed.markdown;
    expect(parseMarkdown(out).children!.length).toBe(2);
    expect(out).toBe("- a\n- b\n\n* c\n");
  });
});
