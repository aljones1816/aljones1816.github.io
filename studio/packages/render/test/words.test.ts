// SEC-07: the word count is linear and gives the same result as the old regex chain.
import { describe, expect, it } from "vitest";
import { wordCount } from "../src/words.ts";

/** The previous implementation (quadratic on unclosed `](`), kept here as the reference. */
function reference(body: string): number {
  const text = body
    .replace(/^ {0,3}:{2,}.*$/gm, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\]\([^)]*\)/g, " ")
    .replace(/[#>*_`~|[\]-]+/g, " ");
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

function rng(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
}

describe("wordCount", () => {
  it("matches the reference on examples", () => {
    const cases = [
      "",
      "one two three",
      "![alt text](/media/a.png) after",
      "a [link](https://x.y/z) b",
      "::: figure\ncaption words\n:::",
      "# Heading — with *emphasis* and `code`",
      "unclosed ](no paren here and ![img](",
      "nested [a [b](c) d](e) f",
      "été 2026 ünïcödé 中文",
      "x](y\n)z ![a]b](c) ![q](r",
    ];
    for (const c of cases) expect(wordCount(c), c).toBe(reference(c));
  });

  it("matches the reference on random Markdown-ish input", () => {
    const alphabet = ["a", "b", "1", " ", "\n", "!", "[", "]", "(", ")", ":", "::", "#", "-", "é", "\t", "`"];
    const r = rng(7);
    for (let n = 0; n < 3000; n++) {
      let s = "";
      const len = Math.floor(r() * 60);
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(r() * alphabet.length)];
      expect(wordCount(s), JSON.stringify(s)).toBe(reference(s));
    }
  });

  it("stays linear on 1 MB adversarial inputs", () => {
    const MB = 1 << 20;
    const inputs = ["](", "![a](", "![", "]((", "!["].map((u) => u.repeat(Math.ceil(MB / u.length)).slice(0, MB));
    for (const input of inputs) {
      const t = performance.now();
      wordCount(input);
      expect(performance.now() - t, input.slice(0, 6)).toBeLessThan(250);
    }
  });
});
