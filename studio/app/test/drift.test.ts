/**
 * Drift checks against the public site: the studio's design tokens and its frontmatter field
 * definitions are copies, and these tests fail when the originals change underneath them.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { COLLECTION_ORDER, COLLECTIONS } from "../src/lib/collections.ts";

// Read from disk: Vitest stubs CSS imports, ?raw included.
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const siteCss = read("../../../src/styles/global.css");
const studioTokens = read("../src/styles/tokens.css");
const contentConfig = read("../../../src/content.config.ts");

/** Custom properties declared in the first :root block of a stylesheet. */
function rootVars(css: string): Map<string, string> {
  const block = /:root\s*\{([\s\S]*?)\n\}/.exec(css.replace(/\/\*[\s\S]*?\*\//g, ""))?.[1] ?? "";
  const out = new Map<string, string>();
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out.set(m[1], m[2].trim().replace(/\s+/g, " "));
  return out;
}

describe("design tokens", () => {
  const site = rootVars(siteCss);
  const studio = rootVars(studioTokens);
  const shared = [...studio.keys()].filter((k) => /^--(color|font|space)-/.test(k));

  it("shares the site's palette, families and spacing", () => {
    expect(shared.length).toBeGreaterThan(15);
    for (const k of shared) {
      expect(site.has(k), `${k} is not a site token`).toBe(true);
      expect(studio.get(k), k).toBe(site.get(k));
    }
  });

  it("covers every site colour", () => {
    for (const k of site.keys()) if (k.startsWith("--color-")) expect(studio.has(k), k).toBe(true);
  });
});

describe("collection fields", () => {
  /** Top-level keys of each collection's z.object schema in src/content.config.ts. */
  function schemaKeys(name: string): string[] {
    const start = contentConfig.indexOf(`const ${name} = defineCollection(`);
    expect(start, name).toBeGreaterThan(-1);
    const rest = contentConfig.slice(start);
    const end = rest.indexOf("\n});");
    const body = rest.slice(rest.indexOf("schema: z.object({"), end);
    return [...body.matchAll(/^ {4}(\w+):/gm)].map((m) => m[1]);
  }

  for (const c of COLLECTION_ORDER) {
    it(`${c} matches content.config.ts`, () => {
      const site = schemaKeys(c).sort();
      const studio = COLLECTIONS[c].fields.map((f) => f.key).sort();
      expect(studio).toEqual(site);
    });
  }

  it("uses the same enum options as the site", () => {
    for (const c of COLLECTION_ORDER) {
      for (const f of COLLECTIONS[c].fields) {
        if (f.kind !== "enum") continue;
        const start = contentConfig.indexOf(`const ${c} = defineCollection(`);
        const m = new RegExp(`\\n {4}${f.key}: z\\.enum\\(\\[([^\\]]*)\\]`).exec(contentConfig.slice(start));
        expect(m, `${c}.${f.key}`).not.toBeNull();
        const site = [...m![1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
        expect(f.options, `${c}.${f.key}`).toEqual(site);
      }
    }
  });
});
