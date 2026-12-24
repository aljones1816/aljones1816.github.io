/**
 * Terraced relief: the per-study quantisation (the "terraced" preset's art direction).
 *
 * Each study has a fixed TerraceSpec (types.ts): never per frame, never per hour. The domain was
 * started from defaultSpec over the frame + drift footprint (σ 2: lo = p1, hi = p99.5 of land)
 * and then curated by eye against the approved mock (terrain/reference/terraced/):
 *  - sigma: real 120 m cells are far rougher than the mock's synthetic field; σ 3–5 cells (land
 *    only, before quantisation) turns one-cell spires and slivers into broad shelves while
 *    keeping coastlines, crests and valleys;
 *  - hi above the footprint's p99.5 (as the reference's ×0.89 does), so the navy top tiers stay
 *    on the real high ground;
 *  - gamma ≠ 1 only where the relief is bunched at one end (Mount Desert Island).
 *
 * Mapping back to metres: v = clamp((m − lo) / (hi − lo)) ^ gamma; tier k (1…5) begins at
 *   m_k = lo + (hi − lo) · thresholds[k − 1] ^ (1 / gamma)
 * (quantize.ts boundaryMetres). The boundary metres are written beside each study; tier 0 is
 * all land below the first. Water / NoData is never a shelf. The shelves are a stylised relief:
 * each tier is one flat plate of height step (grid units), not to scale.
 *
 * `stepK` (optional, default 1): the per-landscape vertical scale the brief allows. The shelf
 * step is STEP_OF_FRAME × frame height × stepK. Steep, compact relief (Mount Desert Island's
 * domes, Casco Bay's islands) at the full step stacks into thin columns; a lower step keeps
 * them broad plates. It never adds relief: the tiers come from the same fixed domain.
 *
 * `back` (grid units, optional): composition only. The oblique camera compresses ground depth by
 * cos 25°, so the frame sees ≈ 10 % more ground than its plan window; on inland grids that runs
 * past the grid's front edge. `back` moves the ground shown at the frame centre that far north,
 * so the landform sits mid-plate (the upper mist is deeper than the lower) and an inland grid's
 * front edge stays low. The grid's cut edges themselves dissolve into the paper (plate.ts
 * fadeEdges).
 */
import { SITE_PAPER_HEX } from "../paper.ts";
import type { Inks } from "../ramp.ts";
import { STEP_OF_FRAME, TIERS, TILT_DEG, type Placement, type TerraceSpec } from "./types.ts";
import { CATALOG } from "./palettes.ts";

/** Frame height every study is composed for (320 × 284 frame). */
export const FRAME_H = 284;
const EVEN = [1 / 6, 2 / 6, 3 / 6, 4 / 6, 5 / 6];
const step = STEP_OF_FRAME * FRAME_H; // ≈ 24.37 grid units per tier

interface StudySpec {
  spec: TerraceSpec;
  back?: number;
  stepK?: number;
}

const s = (lo: number, hi: number, sigma: number, gamma = 1, back = 0, stepK = 1): StudySpec => ({
  spec: { lo, hi, gamma, thresholds: EVEN, sigma, step: step * stepK },
  back,
  stepK,
});

export const TERRACED: Record<string, StudySpec> = {
  // Lake Travis: dissected limestone hills 184–400 m (p1–p99.5 at σ 2) over 115 m cells, the
  // reservoir at 208 m. σ 5 and γ 1.3: the valley floor and lower benches become broad tier
  // 0–2 shelves around the lake and only the divides reach the upper tiers, instead of every
  // small hill crossing every boundary (a camouflage mosaic at σ 3.5). Tiers begin at 264, 306,
  // 343, 377, 409 m. back 32: the drift runs south (+16), toward the grid's front edge.
  "lake-travis-01": s(205, 440, 5, 1.3, 32),
  // Santa Ynez: sea level to the crest (p99.5 1644 m, max 1753 at σ 2) at 120 m cells.
  // Tiers begin at 304, 603, 903, 1202, 1501 m: the top tier only on the crest's summits.
  // back 40: the crest sits mid-plate instead of under the upper mist (the sea in front).
  "santa-ynez-crest-01": s(5, 1800, 3, 1, 40),
  // Mount Desert Island: most land is 0–50 m, the granite domes rise to 466 m (Cadillac).
  // σ 3.5, step × 0.6: at the full step the domes stacked into thin candles. hi 470 (above the
  // smoothed maximum) keeps the upper boundaries to the real summits; γ 0.8 lifts the domes'
  // flanks into the middle tiers while islets below 52 m stay flat tier 0.
  // Tiers begin at 52, 121, 199, 284, 375 m.
  "mount-desert-island-01": s(2, 470, 3.5, 0.8, 0, 0.6),
  // Colorado River: canyonlands 129–342 m over 95 m cells, the escarpment to the plain.
  // σ 5, γ 1.2: the plain and the river's valley read as broad low shelves under the
  // escarpment. Tiers begin at 192, 232, 269, 304, 338 m. back 30: an inland grid; keeps its
  // front edge low.
  "colorado-river-01": s(140, 370, 5, 1.2, 30),
  // Point Arguello: coastal terraces to Tranquillon ridge (p99.5 488 m, max 573 at σ 2).
  // Tiers begin at 95, 180, 265, 350, 435 m. back 20: Tranquillon ridge mid-plate.
  "point-arguello-01": s(10, 520, 3, 1, 20),
  // Casco Bay: drowned ridges, 0–150 m (p99.5 111 m at σ 2). γ 0.85 spreads the low islands
  // and peninsulas over the lower tiers; islets below 18 m stay flat tier 0. step × 0.65: the
  // islands are small, and at the full step they stood as columns. Tiers begin at 18, 37, 59,
  // 81, 105 m; the upper tiers occur only on the inland hills, as the relief allows.
  "casco-bay-01": s(2, 130, 3, 0.85, 0, 0.65),
};

const FALLBACK = s(0, 1000, 3);

export function terracedSpec(id: string): TerraceSpec {
  return (TERRACED[id] ?? FALLBACK).spec;
}

/** The raster's yc (the ground row fixed under the tilt) for a frame: the frame centre, or with
 * `back`, the row that puts ground `back` units north of the frame centre at the frame centre. */
export function terracedYc(id: string, view: { y: number; h: number }): number {
  const yf = view.y + view.h / 2;
  const back = TERRACED[id]?.back ?? 0;
  if (!back) return yf;
  const k = 1 / Math.cos((TILT_DEG * Math.PI) / 180);
  const g0 = yf - back;
  return (g0 - yf * k) / (1 - k);
}

/** The vector layer over a terraced plate: only Explore draws lines (survey grid, contours, in
 * the site's foreground ink); water and ground are the page paper, as the raster draws them. */
export const TERRACED_INKS: Inks = {
  ground: SITE_PAPER_HEX,
  water: SITE_PAPER_HEX,
  line: CATALOG.foreground,
  lineOnDark: SITE_PAPER_HEX,
  darkBelow: 0,
  darkOpacity: 1,
  lineScale: 1,
  lines: { primary: { width: 1.1, opacity: 0.85 }, intermediate: { width: 0.6, opacity: 0.3 } },
};

/** Ground (grid units) kept around the frame and its drift when the oblique image is cropped. */
export const CROP_MARGIN = 8;

/**
 * The ground the oblique image needs to cover everything the plate can show: the frame (screen
 * space) swept over its drift, plus CROP_MARGIN, mapped back through the camera. At the top of
 * the window the ground at height 0 suffices (anything behind it and taller is drawn higher
 * up); at the bottom the ground reaches further forward by the highest shelf's lift, whose top
 * can stand in the window. Whole grid units, clamped to the grid.
 */
export function obliqueView(
  spec: TerraceSpec,
  yc: number,
  frame: Placement,
  drift: readonly [number, number],
  grid: { cols: number; rows: number },
  tilt = TILT_DEG,
): Placement {
  const t = (tilt * Math.PI) / 180;
  const ct = Math.cos(t);
  const zLift = (TIERS - 1) * spec.step * Math.sin(t);
  const X0 = frame.x + Math.min(0, drift[0]) - CROP_MARGIN;
  const X1 = frame.x + frame.w + Math.max(0, drift[0]) + CROP_MARGIN;
  const Y0 = frame.y + Math.min(0, drift[1]) - CROP_MARGIN;
  const Y1 = frame.y + frame.h + Math.max(0, drift[1]) + CROP_MARGIN;
  const x0 = Math.max(0, Math.floor(X0));
  const x1 = Math.min(grid.cols, Math.ceil(X1));
  const y0 = Math.max(0, Math.floor(yc + (Y0 - yc) / ct));
  const y1 = Math.min(grid.rows, Math.ceil(yc + (Y1 + zLift - yc) / ct));
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}
