/**
 * Living Terrain — art direction (the render layer's half of the data/render split).
 *
 * The pipeline publishes truthful data per study (contours split by measured slope class,
 * water, the elevation grid; docs/TERRAIN_CONTRACT.md). A *treatment* decides how it is drawn.
 * The plate is shadow-led: the primary mark is the light of the real sun (or moon) over the
 * place at this instant, cast across the real elevation grid (render/shade.ts, render/sun.ts).
 * Since v4 the default prints that light continuously through a 6-stop tonal ramp whose colours
 * follow the sky (render/palette.ts); the v3 hard-edged tone steps remain as ?preset=aquatint.
 * Contours print in three levels (the study's chosen levels, index, fine); the survey grid,
 * marker and spot height appear only in Explore.
 *
 * The same treatment drives the build-time static.svg (render/static.ts: the time-neutral first
 * paint, lit from overhead), the live plate (client/live.ts + client/sun-worker.ts) and the
 * relief model's colours (client/relief-gl.ts). Nothing here can change the data.
 */

export const INK = "#263D41";
export const LICHEN = "#84998B";
export const PAPER = "#E7E8DE"; // terrain paper: the plate
export const LIMESTONE = "#F1EFE6";
/** Water: the page itself. The plate has no frame; the page is sea level and the land rises
 * out of it, so water is the page colour (--color-paper) by day and by night. */
export const SEA = LIMESTONE;

/** Plate aspect the frame is composed for (width / height), the study viewport's 320 × 284. */
export const FRAME_ASPECT = 320 / 284;

/** One posterised tone. Day steps shade land darker than k × the light a flat field gets
 * (k = 0: in shadow, cast or self-shadowed). Night steps with `above` light the faces turned to
 * the moon brighter than k × flat. */
export interface Step {
  k: number;
  fill: string;
  opacity?: number;
  above?: boolean;
}

/** Treatments, switchable with ?preset=. "aquatint" is the v3 plate (hard-edged traced tone
 * steps, ./plate.ts); the others are continuous plates (./palette.ts): the same light printed
 * through a smooth 6-stop ramp ("sage", the default), a warm/cool relief print ("relief") or a
 * graphic four-tone cut ("graphic"). */
export type PresetName = "aquatint" | "sage" | "relief" | "graphic";
export const PRESETS: PresetName[] = ["sage", "aquatint", "relief", "graphic"];
export const DEFAULT_PRESET: PresetName = "sage";
export type RasterPreset = Exclude<PresetName, "aquatint">;
export const isRaster = (p: PresetName): p is RasterPreset => p !== "aquatint";

export interface Preset {
  /** Daylight: tone steps, lightest first. */
  sun: Step[];
  /** First paint, before the client knows the time: light from directly overhead, so tone
   * follows steepness alone and nothing pretends to be an hour of the day. */
  neutral: Step[];
  /** The inked contours: the study's few chosen levels, or every index contour. Stroke width
   * follows the published slope class (gentle → steep). */
  lines: { set: "dominant" | "index"; weights: [number, number, number, number]; opacity: number };
}

/** Night plate (sun below civil twilight): the same artwork inverted onto a dark ground. The
 * moon, when up, lights the faces turned to it in the palette's light tones, scaled by its
 * phase; its shadows are softer (more smoothing) and lower in contrast than the sun's. */
export const NIGHT = {
  ground: INK, // ink becomes the plate
  water: SEA, // the page is sea level, night or day
  line: PAPER,
  lineOpacity: 0.62,
  shoreOpacity: 0.4,
  moon: [
    { k: 0, fill: "#1A2B2E", opacity: 0.7 }, // moon shadow (cast or self)
    { k: 1.0, fill: "#3C5557", opacity: 0.9, above: true }, // faces turned to the moon
    { k: 1.3, fill: LICHEN, opacity: 0.55, above: true }, // squarely moonlit
  ] as Step[],
  /** Extra smoothing (cells) for moonlight: softer, rounder shadow edges. */
  moonSigma: 1.2,
};

/** The traced (v3) treatment's tone steps; the relief model uses them for every preset. */
export const PRESET: Record<"aquatint", Preset> = {
  // Aquatint plate: three bitten tones, fog, lichen and ink (true shadow), plus the study's few inked contours.
  aquatint: {
    sun: [
      { k: 0.72, fill: "#CBD3C5" },
      { k: 0.36, fill: "#8FA297" },
      { k: 0, fill: INK },
    ],
    neutral: [
      { k: 0.97, fill: "#D8DDD1" },
      { k: 0.9, fill: "#BCC6B9" },
    ],
    lines: { set: "dominant", weights: [1.0, 1.3, 1.75, 2.3], opacity: 0.9 },
  },
};

export interface Treatment {
  preset: PresetName;
  /** Composition: a window into the study grid, by centre and width in grid units. The height
   * follows FRAME_ASPECT. Plates crop it with "slice" (centre-weighted). */
  frame: { cx: number; cy: number; w: number };
  /** Ambient drift across the grid over a cycle (grid units). Defaults to the manifest's drift
   * scaled to the frame, so a tighter crop does not move faster on screen. */
  drift?: [number, number];
  /** Lighting: vertical exaggeration of the relief and smoothing (cells) of the lit surface.
   * The direction is never chosen here: it is the sun's (or moon's) real position. */
  light: { ve: number; sigma: number };
  /** The few contour levels (metres) inked as confident strokes. */
  dominant: number[];
  water: string;
  shore: { width: number; opacity: number };
  /** Explore only: hairline contours every n-th level; lighter on crowded steep runs, and
   * dropped on small plates so they never alias. */
  secondary: { every: number; width: number; opacity: number; crowdFrom: number; crowdOpacity: number };
}

const base: Omit<Treatment, "preset"> = {
  frame: { cx: 0, cy: 0, w: 320 },
  light: { ve: 1, sigma: 1 },
  dominant: [],
  water: SEA,
  // The coast as a quiet lichen hairline (Dec 2026 shoreline study, option B + C).
  shore: { width: 0.6, opacity: 0.75 },
  secondary: { every: 1, width: 0.55, opacity: 0.8, crowdFrom: 3, crowdOpacity: 0.4 },
};

type Override = Partial<Omit<Treatment, "secondary" | "shore" | "light">> & {
  secondary?: Partial<Treatment["secondary"]>;
  shore?: Partial<Treatment["shore"]>;
  light?: Partial<Treatment["light"]>;
};

/** Per-study art direction. What each place's geography asked for is noted beside it. */
const studies: Record<string, Override> = {
  // The whole reservoir: the lake winding up from Mansfield Dam, a held breath of bare paper in
  // dissected limestone hills. Low relief (300 m) over 115 m cells needs VE 4 for the light to
  // bite. Inked: 250 and 350 m, bench levels of the hills (clear of the 208 m shore).
  "lake-travis-01": {
    frame: { cx: 170, cy: 152, w: 320 },
    light: { ve: 4, sigma: 1.2 },
    dominant: [250, 350],
  },
  // The Santa Barbara front range, Goleta to Carpinteria: one long crest across the plate, its
  // south-facing canyons falling to the coastal plain and a bare-paper sea. VE 1.6 at 120 m.
  "santa-ynez-crest-01": {
    frame: { cx: 170, cy: 160, w: 320 },
    light: { ve: 1.6, sigma: 1.1 },
    dominant: [400, 800],
    secondary: { crowdFrom: 2, crowdOpacity: 0.32, opacity: 0.7 },
  },
  // The island and its bays: granite domes scoured north–south, Somes Sound, and the islands of
  // Blue Hill Bay and Frenchman Bay as scattered figures on open water. VE 2.2 at 120 m.
  "mount-desert-island-01": {
    frame: { cx: 170, cy: 162, w: 320 },
    light: { ve: 2.2, sigma: 1.1 },
    dominant: [100, 300],
  },
  // The river leaving the hills: Lake Austin's incised meanders in the canyonlands, then the
  // escarpment giving way to the flat plain at Austin. VE 3.5 at 95 m.
  "colorado-river-01": {
    frame: { cx: 170, cy: 158, w: 320 },
    light: { ve: 3.5, sigma: 1.2 },
    dominant: [200, 250],
  },
  // Point Conception east: parallel canyons falling to a bare-paper sea along the bottom edge.
  // VE 1.6 at 130 m.
  "gaviota-coast-01": {
    frame: { cx: 170, cy: 156, w: 320 },
    light: { ve: 1.6, sigma: 1.1 },
    dominant: [400, 800],
    secondary: { crowdFrom: 2, crowdOpacity: 0.32, opacity: 0.7 },
  },
  // West-facing coast candidates (Dec 2026), alternatives to the Gaviota study.
  // The corner of California: Point Conception and Point Arguello, Tranquillon ridge between,
  // sea along the west and south edges. 630 m of relief at 130 m cells, so VE 2.2.
  "point-arguello-01": {
    frame: { cx: 170, cy: 156, w: 320 },
    light: { ve: 2.2, sigma: 1.1 },
    dominant: [200, 400],
  },
  // Big Sur: the Santa Lucia Range out of the sea, 1,700 m in a few kilometres. VE 1.4 at 130 m.
  "big-sur-01": {
    frame: { cx: 170, cy: 156, w: 320 },
    light: { ve: 1.4, sigma: 1.1 },
    dominant: [400, 1000],
    secondary: { crowdFrom: 2, crowdOpacity: 0.32, opacity: 0.7 },
  },
  // Morro Bay: the bay, the sandspit and the chain of volcanic morros. VE 2 at 100 m.
  "morro-bay-01": {
    frame: { cx: 170, cy: 156, w: 320 },
    light: { ve: 2, sigma: 1.1 },
    dominant: [100, 300],
  },
  // Point Reyes: the peninsula, Drakes Bay and Tomales Bay along the fault. VE 2.4 at 120 m.
  "point-reyes-01": {
    frame: { cx: 170, cy: 156, w: 320 },
    light: { ve: 2.4, sigma: 1.1 },
    dominant: [100, 300],
  },
  // The whole bay, Cape Elizabeth to Harpswell: the land-and-water pattern of parallel drowned
  // ridges and island chains is the subject, read like a map. 125 m cells flatten the slopes,
  // so VE 4; the 20 m and 50 m levels inked.
  "casco-bay-01": {
    frame: { cx: 170, cy: 174, w: 320 },
    light: { ve: 4, sigma: 1.4 },
    dominant: [20, 50],
  },
};

export function isPreset(p: unknown): p is PresetName {
  return typeof p === "string" && (PRESETS as string[]).includes(p);
}

export function treatmentFor(id: string, preset: PresetName = DEFAULT_PRESET): Treatment {
  const o = studies[id] ?? {};
  return {
    ...base,
    ...o,
    preset,
    frame: o.frame ?? base.frame,
    light: { ...base.light, ...o.light },
    shore: { ...base.shore, ...o.shore },
    secondary: { ...base.secondary, ...o.secondary },
  };
}

/** The frame as a viewport rectangle (grid units). */
export function frameRect(t: Treatment): { x: number; y: number; w: number; h: number } {
  const { cx, cy, w } = t.frame;
  const h = Math.round((w / FRAME_ASPECT) * 10) / 10;
  return { x: Math.round((cx - w / 2) * 10) / 10, y: Math.round((cy - h / 2) * 10) / 10, w, h };
}
