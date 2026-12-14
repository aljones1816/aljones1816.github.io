// The publication policy shared by the studio and the Worker (SEC-02/03/04/05, reserved slugs).
import { describe, expect, it } from "vitest";
import { isSafeFrontmatterUrl, pageSlugError, privateText, publishErrors, unsafeFrontmatterUrls } from "../src/publishcheck.ts";

describe("frontmatter URLs", () => {
  it("allows http(s), mailto, site-relative and fragments only", () => {
    for (const ok of ["https://x.y", "HTTP://x", "mailto:a@b.c", "/about", "/", "#top", "  https://x.y  "]) expect(isSafeFrontmatterUrl(ok), ok).toBe(true);
    for (const bad of ["javascript:alert(1)", " javascript:x", "java\tscript:x", "data:x", "//evil", "about", "./x", "tel:1", "https://x\u0000y", ""]) expect(isSafeFrontmatterUrl(bad), bad).toBe(false);
  });
  it("finds every href/src/url at any depth", () => {
    const data = { links: [{ label: "a", href: "javascript:1" }, { label: "b", href: "/ok" }], away: { photos: [{ src: "data:x", alt: "" }] }, currently: [{ href: "//x" }], title: "javascript:not-a-url-field" };
    expect(unsafeFrontmatterUrls(data).map((u) => u.path)).toEqual(["links[0].href", "away.photos[0].src", "currently[0].href"]);
  });
});

describe("privateText", () => {
  it("finds comments (multi-line, several per line) and draft placeholders, outside code fences", () => {
    const src = ["---", "title: x", "---", "", "a <!-- one --> b <!-- two", "still two -->", "", "[Draft: x]", "", "~~~", "<!-- code -->", "[Draft in code]", "~~~", "", "- [draft] item"].join("\n");
    expect(privateText(src).map((p) => [p.kind, p.line])).toEqual([
      ["comment", 5],
      ["comment", 5],
      ["draft", 8],
      ["draft", 15],
    ]);
  });
});

describe("page slugs", () => {
  it("reserves route slugs and refuses renames to or from route pages", () => {
    expect(pageSlugError("media")).toMatch(/reserved/);
    expect(pageSlugError("notes")).toBeNull();
    expect(pageSlugError("notes", "notes")).toBeNull();
    expect(pageSlugError("intro", "notes")).toMatch(/cannot be renamed/);
    expect(pageSlugError("workbench", "intro")).toMatch(/cannot be renamed/);
    expect(pageSlugError("about-me", "about")).toBeNull();
  });
});

describe("publishErrors (the server-side gate)", () => {
  it("is empty for a normal document and lists every problem otherwise", () => {
    expect(publishErrors("notes", "x", `---\ntitle: "x"\n---\n\nHello *world*.\n`)).toEqual([]);
    const errs = publishErrors("pages", "media", `---\ntitle: "x"\ncurrently:\n  - label: "a"\n    text: "b"\n    href: "javascript:x"\n---\n\n<script>x</script>\n\n:::figure{layout=evil}\n![a](/a.png)\n:::\n`);
    expect(errs.join("\n")).toMatch(/HTML removed/);
    expect(errs.join("\n")).toMatch(/layout/);
    expect(errs.join("\n")).toMatch(/currently\[0\]\.href/);
    expect(errs.join("\n")).toMatch(/reserved/);
  });
  it("stays cheap on a large document (Workers CPU budget)", () => {
    const para = "Some *text* with a [link](https://example.com) and `code`.\n\n";
    const src = `---\ntitle: "x"\n---\n\n` + para.repeat(1500); // ~90 KB
    publishErrors("notes", "x", src);
    const t = performance.now();
    publishErrors("notes", "x", src);
    expect(performance.now() - t).toBeLessThan(200);
  });
});
