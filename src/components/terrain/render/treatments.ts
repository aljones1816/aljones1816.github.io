/**
 * Living Terrain — art direction (the render layer's half of the data/render split).
 *
 * The pipeline publishes truthful data per study (contours at a fine interval split by measured
 * slope class, hillshade rings, water, the elevation grid; docs/TERRAIN_CONTRACT.md). A
 * *treatment* decides how that data is drawn: which contours dominate, how ink weight follows the
 * ground, the quiet aquatint of the hillshade, the water as untouched paper, and the frame: a
 * window into the study's real grid. Nothing here can change the data, only its presentation.
 *
 * The same treatment drives the build-time static.svg (render/static.ts), the live drawing
 * (client/live.ts) and the relief model's colours (client/relief-gl.ts).
 */

export const INK = "#263D41";
export const LICHEN = "#84998B";
export const PAPER = "#E7E8DE"; // terrain paper: the plate
export const LIMESTONE = "#F1EFE6";

/** Plate aspect the frame is composed for (width / height), the study viewport's 320 × 284. */
export const FRAME_ASPECT = 320 / 284;

export interface Treatment {
  /** Composition: a window into the study grid, by centre and width in grid units. The height
   * follows FRAME_ASPECT. Plates crop it with "slice" (centre-weighted), so put the subject
   * near the centre and let landforms run off the edges. */
  frame: { cx: number; cy: number; w: number };
  /** Ambient drift across the grid over a cycle (grid units). Defaults to the manifest's drift
   * scaled to the frame, so a tighter crop does not move faster on screen. */
  drift?: [number, number];
  /** Water: left as (nearly) bare paper — negative space, no invented bathymetry. */
  water: string;
  shore: { width: number; opacity: number };
  /** Aquatint: the published hillshade rings to print, darkest last. `q` picks a ring by its
   * land-area quantile (contours.json shade.rings[].q). */
  shade: { q: number; fill: string; opacity: number }[];
  /** Dominant contours: few, inked. `every` is in metres (a multiple of the contour interval);
   * default the manifest's index interval. Stroke width follows the published slope class
   * (gentle → steep), so lines bear down where the ground falls away. `ink` is the stroke
   * opacity of the light and heavy ink passes (a slow, deterministic value-noise field). */
  dominant: {
    every?: number;
    weights: [number, number, number, number];
    ink: [number, number];
    inkScale: number;
    inkShare: number;
  };
  /** Secondary contours: hairlines, every n-th level only. Runs on slope classes ≥ `crowdFrom`
   * (where lines bunch up) are lighter, and dropped on small plates so they never alias. */
  secondary: { every: number; width: number; opacity: number; crowdFrom: number; crowdOpacity: number };
  /** Resting survey marker: a single small oxide point, or none. The ring, spot height and the
   * survey grid appear only on interaction (hover, Explore). */
  restMarker: "dot" | "none";
}

const base: Treatment = {
  frame: { cx: 0, cy: 0, w: 320 },
  water: "#EEEEE6",
  shore: { width: 0.75, opacity: 0.5 },
  shade: [
    { q: 26, fill: "#CBD3C6", opacity: 0.55 },
    { q: 8, fill: "#A9B6A9", opacity: 0.45 },
  ],
  dominant: { weights: [0.7, 0.95, 1.3, 1.75], ink: [0.72, 0.93], inkScale: 26, inkShare: 0.45 },
  secondary: { every: 2, width: 0.55, opacity: 0.85, crowdFrom: 3, crowdOpacity: 0.4 },
  restMarker: "dot",
};

type Override = Partial<Omit<Treatment, "dominant" | "secondary" | "shore">> & {
  dominant?: Partial<Treatment["dominant"]>;
  secondary?: Partial<Treatment["secondary"]>;
  shore?: Partial<Treatment["shore"]>;
};

/** Per-study art direction. What each place's geography asked for is noted beside it. */
const studies: Record<string, Override> = {
  // Drowned tributary valleys: the lake is the figure, a held breath of bare paper ringed by
  // finely dissected limestone hills. Low relief (220 m), so dominants every 40 m (240, 280,
  // 320: not 210, which would ink the 208 m lake shore twice) and every 10 m secondary kept,
  // or the hills go blank.
  "lake-travis-01": {
    frame: { cx: 215, cy: 140, w: 230 },
    dominant: { every: 40 },
    secondary: { every: 1, opacity: 0.75 },
  },
  // The crest as one long diagonal gesture running off both edges; steep south-facing canyons
  // carry the heaviest ink. 200 m dominants, 40 m hairlines, lighter where they bunch.
  "santa-ynez-crest-01": {
    frame: { cx: 175, cy: 185, w: 220 },
    dominant: { weights: [0.6, 0.85, 1.25, 1.8] },
    secondary: { every: 1, opacity: 0.7, crowdFrom: 2, crowdOpacity: 0.32 },
  },
  // Granite domes, close: the glacial whalebacks fill the plate instead of the island sitting
  // whole like a map figure. Ponds and the Sound read as bare paper between them.
  "mount-desert-island-01": {
    frame: { cx: 222, cy: 150, w: 170 },
    dominant: { weights: [0.75, 1.0, 1.4, 1.85] },
  },
  // One meander as the gesture: the incised river loop with side canyons cutting the
  // escarpment; 50 m dominants trace the canyon rims.
  "colorado-river-01": {
    frame: { cx: 205, cy: 190, w: 240 },
  },
  // Crest to coast: parallel canyons run down to a bare-paper sea along the bottom edge.
  "gaviota-coast-01": {
    frame: { cx: 200, cy: 162, w: 232 },
    dominant: { weights: [0.6, 0.85, 1.25, 1.8] },
    secondary: { every: 1, opacity: 0.7, crowdFrom: 2, crowdOpacity: 0.32 },
    shore: { width: 0.9, opacity: 0.62 },
  },
  // Parallel glaciated fingers, all one direction, partly drowned: the rhythm is the subject.
  // 60 m of relief, so 10 m dominants and 4 m hairlines.
  "casco-bay-01": {
    frame: { cx: 190, cy: 175, w: 230 },
    shore: { opacity: 0.55 },
  },
};

export function treatmentFor(id: string): Treatment {
  const o = studies[id] ?? {};
  return {
    ...base,
    ...o,
    frame: o.frame ?? base.frame,
    shore: { ...base.shore, ...o.shore },
    dominant: { ...base.dominant, ...o.dominant },
    secondary: { ...base.secondary, ...o.secondary },
    shade: o.shade ?? base.shade,
  };
}

/** The frame as a viewport rectangle (grid units). */
export function frameRect(t: Treatment): { x: number; y: number; w: number; h: number } {
  const { cx, cy, w } = t.frame;
  const h = Math.round((w / FRAME_ASPECT) * 10) / 10;
  return { x: Math.round((cx - w / 2) * 10) / 10, y: Math.round((cy - h / 2) * 10) / 10, w, h };
}
