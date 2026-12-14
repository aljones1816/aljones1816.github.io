// Backstop: the Astro adapter sanitizes every collection and fails the build on renderer errors.
import { describe, expect, it } from "vitest";
import { studioMarkdown } from "../src/astro.ts";

async function renderer(opts: Parameters<typeof studioMarkdown>[0] = {}) {
  return studioMarkdown(opts).createRenderer({ syntaxHighlight: false });
}
const at = (collection: string) => ({ fileURL: `file:///site/src/content/${collection}/x.md` });

describe("studioMarkdown (Astro adapter)", () => {
  it("throws on error-level diagnostics outside dev", async () => {
    const r = await renderer();
    await expect(r.render(":::figure{layout=evil}\n![a](/a.png)\n:::\n", at("notes"))).rejects.toThrow(/src\/content\/notes\/x\.md has 1 renderer error/);
    await expect(r.render("<script>alert(1)</script>\n", at("pages"))).rejects.toThrow(/HTML removed/);
  });
  it("only warns when failOnError is off (astro dev)", async () => {
    const r = await renderer({ failOnError: false });
    const out = await r.render("<img src=x onerror=alert(1)>\n", at("pages"));
    expect(out.code).not.toMatch(/onerror/);
  });
  it("sanitizes pages with the swatch profile (no trusted collections)", async () => {
    const r = await renderer();
    const out = await r.render('<span class="swatch" style="background:#263D41"></span>\n', at("pages"));
    expect(out.code).toContain('<span class="swatch" style="background:#263D41"></span>');
    await expect(r.render('<span class="swatch" style="background:#263D41"></span>\n', at("notes"))).rejects.toThrow(/HTML removed/);
  });
});
