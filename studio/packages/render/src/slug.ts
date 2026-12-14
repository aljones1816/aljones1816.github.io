/**
 * GitHub-style heading slugs, compatible with github-slugger (which Astro uses for heading ids):
 * lower-case, drop everything that is not a letter, mark, number, connector punctuation, space
 * or hyphen, then spaces become hyphens. Repeats get -1, -2… Verified against github-slugger in
 * test/render.test.ts.
 */
const STRIP = /[^\p{L}\p{M}\p{N}\p{Pc} -]/gu;
export function slug(value: string): string {
  return value.toLowerCase().replace(STRIP, "").replace(/ /g, "-");
}
export class Slugger {
  occurrences = new Map<string, number>();
  slug(value: string): string {
    const original = slug(value);
    let result = original;
    while (this.occurrences.has(result)) {
      const n = this.occurrences.get(original)! + 1;
      this.occurrences.set(original, n);
      result = original + "-" + n;
    }
    this.occurrences.set(result, 0);
    return result;
  }
}
