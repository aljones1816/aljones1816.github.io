import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CATALOG, gradeFor, hexRgb, resolvePalette, validateCatalog } from "./palettes.ts";

const clone = () => JSON.parse(JSON.stringify(CATALOG));

test("catalog: six distinct opaque pigments + ink per palette, disjoint biomes, valid fallback", () => {
  validateCatalog(CATALOG);
  const seen = new Set<string>();
  for (const p of Object.values(CATALOG.palettes) as { pigments: string[]; shadowInk: string; biomes: string[] }[]) {
    assert.equal(p.pigments.length, 6);
    assert.equal(new Set(p.pigments.map((h) => h.toLowerCase())).size, 6);
    for (const h of [...p.pigments, p.shadowInk]) assert.match(h, /^#[0-9a-f]{6}$/i);
    for (const b of p.biomes) {
      assert.ok(!seen.has(b), `biome ${b} in two palettes`);
      seen.add(b);
    }
  }
  assert.ok(CATALOG.palettes[CATALOG.fallback]);
});

test("catalog validation rejects bad catalogs", () => {
  const a = clone();
  a.palettes.modernist.pigments[2] = "#C6813";
  assert.throws(() => validateCatalog(a));
  const b = clone();
  b.palettes.modernist.pigments.pop();
  assert.throws(() => validateCatalog(b));
  const c = clone();
  c.palettes.maritime.biomes.push("mediterranean");
  assert.throws(() => validateCatalog(c));
  const d = clone();
  d.fallback = "nope";
  assert.throws(() => validateCatalog(d));
  const e = clone();
  e.palettes.desert.shadowInk = "#31263B80";
  assert.throws(() => validateCatalog(e));
});

test("the approved California Modernist palette is exact", () => {
  assert.deepEqual(CATALOG.palettes.modernist.pigments, ["#E5D8B5", "#D6B253", "#C68139", "#B94D3B", "#4D5B75", "#23374E"]);
  assert.equal(CATALOG.palettes.modernist.shadowInk, "#18293E");
});

test("resolver: normalised biome, fallback, explicit override, unknown override fails", () => {
  for (const [biome, id] of [["mediterranean", "modernist"], ["temperate-coastal", "maritime"], ["limestone hills", "limestone"], ["Temperate Rainforest", "pacific"]]) {
    assert.equal(resolvePalette({ biome }).id, id);
  }
  assert.equal(resolvePalette({}).id, "modernist");
  assert.equal(resolvePalette({ biome: null }).id, "modernist");
  assert.equal(resolvePalette({ biome: "unrecognized" }).id, "modernist");
  assert.equal(resolvePalette({ biome: "mediterranean", paletteId: "maritime" }).id, "maritime");
  assert.throws(() => resolvePalette({ paletteId: "missing" }), /Unknown/);
});

test("every production study carries a curated biome and resolves to its assigned palette", () => {
  const root = new URL("../../../../data/terrain/", import.meta.url);
  const { studies } = JSON.parse(readFileSync(new URL("index.json", root), "utf8")) as { studies: string[] };
  const expected: Record<string, string> = {
    "santa-ynez-crest-01": "modernist",
    "point-arguello-01": "modernist",
    "mount-desert-island-01": "spruce", // owner override (Dec 2026)
    "casco-bay-01": "spruce", // blue hills would read as water on the blue page
    "lake-travis-01": "limestone",
    "colorado-river-01": "limestone",
  };
  assert.deepEqual([...studies].sort(), Object.keys(expected).sort());
  for (const id of studies) {
    const m = JSON.parse(readFileSync(new URL(`${id}.json`, root), "utf8"));
    assert.equal(typeof m.composition.biome, "string", `${id}: composition.biome`);
    assert.equal(resolvePalette({ biome: m.composition.biome, paletteId: m.composition.palette }).id, expected[id], id);
  }
});

test("grade: pigments are the palette's at day, and darken toward the ink at night without reordering", () => {
  const p = resolvePalette({ biome: "mediterranean" });
  const day = gradeFor(p, 0);
  assert.deepEqual(day.pigments, p.pigments.map(hexRgb));
  assert.deepEqual(day.ink, hexRgb(p.shadowInk));
  const lum = (c: number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const night = gradeFor(p, 1);
  night.pigments.forEach((c, i) => assert.ok(lum(c) < lum(day.pigments[i]), `tier ${i} darker at night`));
  for (const c of night.pigments) for (const v of c) assert.ok(Number.isInteger(v) && v >= 0 && v <= 255);
});
