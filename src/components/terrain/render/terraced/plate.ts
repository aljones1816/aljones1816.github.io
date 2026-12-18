/**
 * Terraced relief: the stages put together for one plate (pure; shared by the browser worker,
 * the page's no-worker fallback and the build's static.svg).
 *
 *   geometry (cached per study + spec): field(σ) → TierGrid (sub 2)
 *   light (per sky):                    skyLight → castShadow → gradeFor(palette, night)
 *   image (per view):                   renderTerraces (oblique, or tilt 0 for Explore's plan)
 *
 * Time only changes the light; the shelves never move.
 */
import { field, tierGrid } from "./quantize.ts";
import { castShadow } from "./shadow.ts";
import { skyLight } from "./light.ts";
import { renderTerraces } from "./raster.ts";
import { gradeFor, type ResolvedPalette } from "./palettes.ts";
import { TIERS, TILT_DEG, type Field, type Grade, type Light, type Placement, type TerraceImage, type TerraceSpec, type TierGrid } from "./types.ts";
import type { Sky } from "../sun.ts";

/** TierGrid samples per grid unit for the cast shadow. */
export const SHADOW_SUB = 2;

export interface Geometry {
  field: Field;
  grid: TierGrid;
  spec: TerraceSpec;
}

export function geometry(data: Int16Array, cols: number, rows: number, spec: TerraceSpec): Geometry {
  const f = field(data, cols, rows, spec.sigma);
  return { field: f, grid: tierGrid(f, spec, SHADOW_SUB), spec };
}

export interface Lighting {
  light: Light | null;
  shadow?: { sub: number; data: Float32Array };
  grade: Grade;
}

/** The light of a sky on a geometry (null sky: the build's sculptural base, no cast shadow). */
export function lighting(g: Geometry, palette: ResolvedPalette, sky: Sky | null): Lighting {
  const { light, night } = skyLight(sky);
  const shadow = light ? { sub: SHADOW_SUB, data: castShadow(g.grid, g.spec.step, light) } : undefined;
  return { light, shadow, grade: gradeFor(palette, night) };
}

export function image(g: Geometry, L: Lighting, o: { scale: number; view: Placement; yc: number; tilt?: number }): TerraceImage {
  const img = renderTerraces(g.field, g.spec, { ...o, light: L.light, shadow: L.shadow, grade: L.grade });
  if ((o.tilt ?? TILT_DEG) !== 0) {
    // Only where the image reaches the grid's own back or front edge: a crop's edges lie
    // outside everything the plate can show.
    fadeEdges(img, g.spec, o, L.grade.paper, { back: o.view.y <= 0, front: o.view.y + o.view.h >= g.field.rows });
  }
  return img;
}

/** Ground (grid units) over which the land fades in past the camera's lift at each edge. */
export const EDGE_FADE = 24;

/**
 * The oblique image's back and front edges are cuts of the data, not landforms: straight lines
 * across the plate wherever the frame (or its drift) reaches the grid's edge. They dissolve into
 * the paper instead, like the approved mock's fade into the page. Within the camera's lift of
 * either edge (the rows where the highest shelf can stand clear of the cut) the image is paper;
 * the land eases in over the next EDGE_FADE grid units (smoothstep). Fixed to the image (the
 * grid), so it drifts with the plate and never changes with time.
 */
export function fadeEdges(
  img: TerraceImage,
  spec: TerraceSpec,
  o: { scale: number; tilt?: number },
  paper: [number, number, number],
  edges: { back: boolean; front: boolean } = { back: true, front: true },
): void {
  const t = ((o.tilt ?? TILT_DEG) * Math.PI) / 180;
  const lift = (TIERS - 1) * spec.step * Math.sin(t) * o.scale;
  const band = EDGE_FADE * o.scale;
  const { rgba, w, h } = img;
  if (!edges.back && !edges.front) return;
  for (let r = 0; r < h; r++) {
    const d = Math.min(edges.back ? r + 0.5 : Infinity, edges.front ? h - r - 0.5 : Infinity) - lift;
    if (d >= band) continue;
    let k = d <= 0 ? 0 : d / band;
    k = k * k * (3 - 2 * k); // share of the land kept
    for (let i = r * w * 4, e = i + w * 4; i < e; i += 4) {
      rgba[i] = paper[0] + (rgba[i] - paper[0]) * k;
      rgba[i + 1] = paper[1] + (rgba[i + 1] - paper[1]) * k;
      rgba[i + 2] = paper[2] + (rgba[i + 2] - paper[2]) * k;
    }
  }
}

export const specKey = (s: TerraceSpec) => `${s.sigma}|${s.lo}|${s.hi}|${s.gamma}|${s.thresholds.join(",")}|${s.step}`;
