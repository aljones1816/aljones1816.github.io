/**
 * Palette catalog, biome resolver and colour grade for the terraced relief.
 *
 * The data is palettes.json (the handed-off catalog, colours unchanged), imported as a JSON
 * module so the same file serves Node (type stripping), Vite and module workers.
 * Pure and erasable-only TypeScript.
 *
 * The biome taxonomy is an artistic grouping, not a scientific classification. Only California
 * Modernist was the approved mock's palette; Maritime, Limestone and Spruce & Moss, as assigned,
 * and the night grade were approved by the owner in Dec 2026; the rest are unused proposals.
 */
import catalogJson from "./palettes.json" with { type: "json" };
import { SITE_PAPER_HEX } from "../paper.ts";
import type { Grade, RGB } from "./types.ts";

/** types.ts names ResolvedPalette in its contract comment but does not declare it, so it lives here. */
export interface ResolvedPalette {
  id: string;
  name: string;
  pigments: string[];
  shadowInk: string;
  biomes: string[];
}

export interface PaletteEntry {
  name: string;
  biomes: string[];
  pigments: string[];
  shadowInk: string;
  suggestedLandscape?: string;
}

export interface Catalog {
  paper: string;
  annotation: string;
  foreground: string;
  fallback: string;
  palettes: Record<string, PaletteEntry>;
}

const HEX = /^#[0-9a-f]{6}$/i;

export function validateCatalog(c: Catalog): void {
  if (!c || typeof c !== "object" || !c.palettes) throw new Error("Palette catalog: missing palettes");
  const owner = new Map<string, string>();
  for (const [id, p] of Object.entries(c.palettes)) {
    if (!Array.isArray(p.pigments) || p.pigments.length !== 6) throw new Error(`Palette ${id}: needs exactly six pigments`);
    const seen = new Set<string>();
    for (const h of p.pigments) {
      if (typeof h !== "string" || !HEX.test(h)) throw new Error(`Palette ${id}: bad pigment colour ${String(h)}`);
      const k = h.toLowerCase();
      if (seen.has(k)) throw new Error(`Palette ${id}: duplicate pigment ${h}`);
      seen.add(k);
    }
    if (typeof p.shadowInk !== "string" || !HEX.test(p.shadowInk)) throw new Error(`Palette ${id}: bad shadowInk ${String(p.shadowInk)}`);
    for (const b of p.biomes ?? []) {
      const prev = owner.get(b);
      if (prev) throw new Error(`Biome ${b} is listed in two palettes (${prev}, ${id})`);
      owner.set(b, id);
    }
  }
  if (!c.palettes[c.fallback]) throw new Error(`Palette catalog: fallback palette "${c.fallback}" is missing`);
}

export const CATALOG: Catalog = catalogJson as Catalog;
validateCatalog(CATALOG);

const BIOME_TO_ID = new Map<string, string>();
for (const [id, p] of Object.entries(CATALOG.palettes)) for (const b of p.biomes) BIOME_TO_ID.set(b, id);

const normBiome = (b: string) => b.trim().toLowerCase().replace(/[\s-]+/g, "_");

function resolved(id: string): ResolvedPalette {
  const p = CATALOG.palettes[id];
  return { id, name: p.name, pigments: p.pigments.slice(), shadowInk: p.shadowInk, biomes: p.biomes.slice() };
}

/** An explicit known paletteId wins (unknown throws); otherwise the normalised biome; otherwise
 * the fallback (California Modernist). */
export function resolvePalette(art: { biome?: string | null; paletteId?: string | null }): ResolvedPalette {
  const explicit = art.paletteId;
  if (explicit != null && explicit !== "") {
    if (!Object.prototype.hasOwnProperty.call(CATALOG.palettes, explicit)) throw new Error(`Unknown palette id "${explicit}"`);
    return resolved(explicit);
  }
  const id = (art.biome ? BIOME_TO_ID.get(normBiome(art.biome)) : undefined) ?? CATALOG.fallback;
  return resolved(id);
}

export function hexRgb(hex: string): RGB {
  if (!HEX.test(hex)) throw new Error(`Bad colour ${hex}`);
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)] as RGB;
}

// ---- OKLab mixing (for the provisional night grade) --------------------------------------
const toLin = (v: number) => {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const fromLin = (l: number) => {
  const c = Math.min(1, Math.max(0, l));
  return 255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
};
export function toOklab(c: RGB): [number, number, number] {
  const r = toLin(c[0]), g = toLin(c[1]), b = toLin(c[2]);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
export function fromOklab([L, a, b]: [number, number, number]): RGB {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return [Math.round(fromLin(r)), Math.round(fromLin(g)), Math.round(fromLin(bl))] as RGB;
}

/** Moonlit darkening: fraction of the way each pigment moves toward the shadow ink at night = 1
 * (the mock was daylight only; this grade was approved by the owner, Dec 2026). */
export const NIGHT_INK_MIX = 0.55;

/** Site page colour (--color-paper in src/styles/global.css), the default water/outside colour. */
export const SITE_PAPER: RGB = hexRgb(SITE_PAPER_HEX);

export function gradeFor(p: ResolvedPalette, night: number, paper: RGB = SITE_PAPER): Grade {
  const n = Math.min(1, Math.max(0, Number.isFinite(night) ? night : 0));
  const ink = hexRgb(p.shadowInk);
  const base = p.pigments.map(hexRgb);
  let pigments = base;
  if (n > 0) {
    const t = NIGHT_INK_MIX * n;
    const inkLab = toOklab(ink);
    pigments = base.map((c) => {
      const lab = toOklab(c);
      return fromOklab([lab[0] + (inkLab[0] - lab[0]) * t, lab[1] + (inkLab[1] - lab[1]) * t, lab[2] + (inkLab[2] - lab[2]) * t]);
    });
  }
  return { pigments, ink, paper, night: n };
}
