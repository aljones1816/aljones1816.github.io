/**
 * Phase F hardening: the preview page is built as an HTML string (src/views/preview.ts) and shown in
 * a sandboxed srcdoc frame. Frontmatter is author text and must never become markup, and the
 * sanitized renderer must strip script from non-page collections. (The frame also has no
 * allow-scripts and inherits the app CSP; this checks the string itself.)
 */
import { describe, expect, it } from "vitest";
import { previewHtml } from "../src/views/preview.ts";

const PAYLOAD = `"><img src=x onerror=alert(1)><script>alert(2)</script>`;

/** The page body, without the inlined site CSS. */
const body = (html: string) => html.slice(html.indexOf("<body>"));

describe("preview HTML", () => {
  it("escapes every frontmatter field it shows", async () => {
    const source = `---\ntitle: '${PAYLOAD}'\ndescription: '${PAYLOAD}'\ndate: '${PAYLOAD}'\nupdated: '${PAYLOAD}'\nreadingTime: '${PAYLOAD}'\ntags: ['${PAYLOAD}']\n---\n\nText.\n`;
    const { html } = await previewHtml({ source, collection: "notes", slug: "x" }, {});
    const b = body(html);
    expect(b).not.toMatch(/<img src=x/i);
    expect(b).not.toMatch(/<script/i);
    expect(b).not.toMatch(/onerror=alert\(1\)>/);
    expect(html.slice(0, html.indexOf("<body>"))).not.toMatch(/<title>[^<]*<img/);
  });

  it("strips raw script and event handlers from a note's Markdown", async () => {
    const source = `---\ntitle: t\n---\n\n<script>alert(1)</script>\n\n<img src="/x.png" onerror="alert(2)">\n\n[link](javascript:alert(3))\n`;
    const { html } = await previewHtml({ source, collection: "notes", slug: "x" }, {});
    const b = body(html);
    expect(b).not.toMatch(/<script/i);
    expect(b).not.toMatch(/onerror/i);
    expect(b).not.toMatch(/href="javascript:/i);
  });
});
