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
  water: "#1C2F32", // water stays the quietest field: now the deepest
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
  water: "#EEEEE6",
  shore: { width: 0.8, opacity: 0.5 },
  secondary: { every: 1, width: 0.55, opacity: 0.8, crowdFrom: 3, crowdOpacity: 0.4 },
};

type Override = Partial<Omit<Treatment, "secondary" | "shore" | "light">> & {
  secondary?: Partial<Treatment["secondary"]>;
  shore?: Partial<Treatment["shore"]>;
  light?: Partial<Treatment["light"]>;
};

/** Per-study art direction. What each place's geography asked for is noted beside it. */
const studies: Record<string, Override> = {
  // Dendritic drowned canyons: the lake a held breath of bare paper, the dissected limestone
  // hills around it lit in fine detail. Low relief (220 m) needs VE 2.5 for the light to bite.
  // Inked: 240 and 280 m, bench levels of the hills (not 210: that would ink the 208 m shore).
  "lake-travis-01": {
    frame: { cx: 191, cy: 146, w: 300 },
    light: { ve: 2.5, sigma: 1 },
    dominant: [240, 280],
  },
  // The scarp: one long crest across the plate, its steep south-facing canyons throwing long
  // shadows whenever the sun is low. Real relief, no exaggeration.
  "santa-ynez-crest-01": {
    frame: { cx: 172, cy: 178, w: 300 },
    light: { ve: 1, sigma: 0.9 },
    dominant: [400, 800],
    secondary: { crowdFrom: 2, crowdOpacity: 0.32, opacity: 0.7 },
  },
  // Granite domes: whalebacks scoured north–south, ponds as paper between them.
  "mount-desert-island-01": {
    frame: { cx: 191, cy: 150, w: 300 },
    light: { ve: 1.6, sigma: 0.9 },
    dominant: [100, 300],
  },
  // The meander: the incised loop of the river and the side canyons cutting the escarpment.
  "colorado-river-01": {
    frame: { cx: 191, cy: 176, w: 300 },
    light: { ve: 2.5, sigma: 1 },
    dominant: [200, 250],
  },
  // Crest to coast: parallel canyons falling to a bare-paper sea along the bottom edge.
  "gaviota-coast-01": {
    frame: { cx: 191, cy: 158, w: 300 },
    light: { ve: 1, sigma: 1.3 }, // the canyon walls are finely ribbed: light them as masses
    dominant: [400, 800],
    secondary: { crowdFrom: 2, crowdOpacity: 0.32, opacity: 0.7 },
    shore: { width: 0.9, opacity: 0.6 },
  },
  // The whole bay, Cape Elizabeth to Harpswell: the land-and-water pattern of parallel drowned
  // ridges and island chains is the subject, read like a map. 125 m cells flatten the slopes,
  // so VE 4; the 20 m and 50 m levels inked.
  "casco-bay-01": {
    frame: { cx: 170, cy: 174, w: 320 },
    light: { ve: 4, sigma: 1.4 },
    dominant: [20, 50],
    shore: { opacity: 0.55 },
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
