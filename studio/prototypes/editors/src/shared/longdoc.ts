/**
 * A long realistic document for performance runs: the real notes and the directive corpus,
 * repeated (with numbered headings) until the word count is reached.
 */
export function longDocument(parts: string[], words = 25000): string {
  const out: string[] = [];
  let count = 0;
  let round = 0;
  while (count < words) {
    round++;
    for (const p of parts) {
      // footnote labels and link definitions must stay unique per copy
      const body = p.replace(/\[\^(\w+)\]/g, `[^$1-${round}]`).replace(/^(#{2,3}) (.*)$/gm, `$1 $2 (${round})`);
      out.push(body.trim());
      count += body.split(/\s+/).filter(Boolean).length;
      if (count >= words) break;
    }
  }
  return out.join("\n\n") + "\n";
}
export const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;
