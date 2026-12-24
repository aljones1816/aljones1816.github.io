/**
 * Composition of a study under its treatment: the frame (viewport), drift and survey-grid
 * spacing, validated against the study's real grid. Shared by the build-time study loader
 * (../studies.ts) and the static artwork writer (./static.ts). Pure.
 */
import { isCut } from "./cut/studies.ts";
import { frameRect, type Treatment } from "./treatments.ts";

export interface ManifestLike {
  id: string;
  grid: { cols: number; rows: number; cellSizeMeters: number; originX: number; originY: number };
  elevation: { contourInterval: number; indexContourInterval: number };
  layers?: unknown;
  assets: { layers?: string };
  composition: {
    viewport: { x: number; y: number; w: number; h: number };
    defaultRotation: number;
    drift: { dx: number; dy: number };
  };
}

export interface Composition {
  view: { x: number; y: number; w: number; h: number };
  drift: [number, number];
  gridSpacing: number;
}

/** Survey-grid spacing for a frame width: the finest round spacing with ≤ 14 lines across. */
export function gridSpacingFor(widthM: number): number {
  for (const s of [250, 500, 1000, 2000, 5000]) if (widthM / s <= 14) return s;
  return 10000;
}

export function compose(m: ManifestLike, t: Treatment): Composition {
  const view = frameRect(t);
  const k = view.w / m.composition.viewport.w;
  // Cut paper lies on the page as an object: only the light moves.
  const drift: [number, number] = isCut(m.id, m) ? [0, 0] :
    t.drift ?? [Math.round(m.composition.drift.dx * k), Math.round(m.composition.drift.dy * k)];
  if (m.composition.defaultRotation) throw new Error(`${m.id}: rotated studies need a rotated frame check`);
  // The frame is a window into real data: it must stay on the grid across the whole drift.
  for (const f of [0, 1]) {
    const x = view.x + drift[0] * f;
    const y = view.y + drift[1] * f;
    if (x < 0 || y < 0 || x + view.w > m.grid.cols || y + view.h > m.grid.rows) {
      throw new Error(
        `Terrain treatment for ${m.id}: frame ${JSON.stringify(view)} with drift ${drift} leaves the ` +
          `${m.grid.cols}×${m.grid.rows} grid. Move or shrink the frame (render/treatments.ts).`,
      );
    }
  }
  return { view, drift, gridSpacing: gridSpacingFor(view.w * m.grid.cellSizeMeters) };
}
