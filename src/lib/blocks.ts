/**
 * Setting pictures into a write-up (SPEC §24). A project's text comes from the studio as
 * Markdown; its screenshots and diagrams are kept with the site (src/data/project-figures.ts),
 * each tied to a few words of the paragraph it belongs with. This splits the rendered text into
 * its top-level blocks and puts each figure after the first block that contains its words. A
 * figure whose words are no longer in the text is not lost: it goes at the end.
 */

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

/** The top-level elements of an HTML fragment, in order. Text between them is dropped. */
export function splitBlocks(html: string): string[] {
  const blocks: string[] = [];
  const tag = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/g;
  let depth = 0;
  let start = -1;
  for (let m = tag.exec(html); m; m = tag.exec(html)) {
    if (m[0].startsWith("<!--")) continue;
    const [whole, closing, name] = m;
    const selfClosing = VOID.has(name.toLowerCase()) || whole.endsWith("/>");
    if (!closing) {
      if (depth === 0) start = m.index;
      if (!selfClosing) depth++;
      else if (depth === 0) blocks.push(html.slice(start, tag.lastIndex));
    } else if (depth > 0 && --depth === 0) {
      blocks.push(html.slice(start, tag.lastIndex));
    }
  }
  return blocks;
}

/** The words of a block as someone would read them: no tags, plain quotes, single spaces. */
export function plainText(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;|&#34;|&ldquo;|&rdquo;|[“”]/g, '"')
    .replace(/&#39;|&apos;|&lsquo;|&rsquo;|[‘’]/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;|\s+/g, " ")
    .toLowerCase();
}

export type Segment<F> = { html: string } | { figure: F };

/** The blocks with each figure after the block that has its `after` words (or at the end). */
export function placeFigures<F extends { after: string }>(html: string, figures: readonly F[]): Segment<F>[] {
  const blocks = splitBlocks(html);
  const texts = blocks.map(plainText);
  const at = figures.map((f) => texts.findIndex((t) => t.includes(plainText(f.after))));
  const out: Segment<F>[] = [];
  blocks.forEach((block, i) => {
    out.push({ html: block });
    figures.forEach((f, j) => at[j] === i && out.push({ figure: f }));
  });
  figures.forEach((f, j) => at[j] < 0 && out.push({ figure: f }));
  return out;
}
