/**
 * The continuous plate's palette layer (render/palette.ts has the lighting layer): the colour
 * tokens, the four token ramps, the sky weights that blend them, the treatments' exposure and
 * line settings, and the ramp lookup. Small and pure, so the live chunk can colour the vector
 * layer without the lighting code (which runs in the worker).
 */
import type { Sky } from "./sun.ts";
import { SEA } from "./treatments.ts";
import { SITE_PAPER_HEX } from "./paper.ts";

// ── Tokens ────────────────────────────────────────────────────────────────

export const SITE = { paper: SITE_PAPER_HEX, ink: "#293D3E", oxide: "#A4513B" } as const;

/** Shadow → highlight, stops evenly spaced in tone position (any count ≥ 2). */
export type Ramp = string[];

/** High sun (round 11, the December 2026 midday study's "deep forest"): limestone in the light
 * (the golden ramps' teal → olive → warm stone path at about half their chroma), deep forest
 * green in the shade. Replaced round 8's sage-mint ramp, which read as a pale green against the
 * warm paper. */
export const DAYLIGHT: Ramp = ["#26432C", "#48684E", "#838F71", "#BFBA9E", "#E5DDCA", "#F0EDDF"];
/** Round-7 golden token ramp (kept for the "relief" and "graphic" presets' warmth only). */
export const GOLDEN: Ramp = ["#4A4941", "#716454", "#9B795F", "#BD9875", "#DCC3A0", "#F0E2C9"];
/** Low-sun ramps (round 8): the sun at about 6° and on the horizon. Five stops each. */
export const GOLDEN_6: Ramp = ["#304D49", "#597168", "#A4A18A", "#D6BD96", "#F2E2C4"];
export const GOLDEN_0: Ramp = ["#304549", "#5B6C63", "#AD9A80", "#D4AE88", "#EFD6B2"];
export const DUSK: Ramp = ["#293E42", "#3E5859", "#637B78", "#899C94", "#B5C1B5", "#D8DCD0"];
export const MOONLIGHT: Ramp = ["#172C32", "#263F45", "#405C60", "#68817F", "#A2B4AA", "#D1D9CC"];

export interface Ramps {
  daylight: Ramp;
  /** Sunlit surfaces with the sun at about 6° and at 0°. */
  golden6: Ramp;
  golden0: Ramp;
  dusk: Ramp;
  moonlight: Ramp;
}

// ── Colour helpers ────────────────────────────────────────────────────────

type RGB = [number, number, number];
export const rgb = (h: string): RGB => {
  const v = parseInt(h.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
};
export const hex = (c: RGB) =>
  "#" + c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("").toUpperCase();
const lerp3 = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
export const mixHex = (a: string, b: string, t: number) => hex(lerp3(rgb(a), rgb(b), Math.min(1, Math.max(0, t))));

// OKLab (Björn Ottosson), for blending between ramps.
type Lab = [number, number, number];
const toLin = (v: number) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const toSrgb = (c: number) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
export function oklab(c: RGB): Lab {
  const r = toLin(c[0]), g = toLin(c[1]), b = toLin(c[2]);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
export function fromOklab(L: Lab): RGB {
  const l = (L[0] + 0.3963377774 * L[1] + 0.2158037573 * L[2]) ** 3;
  const m = (L[0] - 0.1055613458 * L[1] - 0.0638541728 * L[2]) ** 3;
  const s = (L[0] - 0.0894841775 * L[1] - 1.291485548 * L[2]) ** 3;
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const b = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return [toSrgb(Math.max(0, r)), toSrgb(Math.max(0, g)), toSrgb(Math.max(0, b))];
}
const mixLab = (a: Lab, b: Lab, t: number): Lab => (t <= 0 ? a : t >= 1 ? b : [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);

// ── Sky → weights (all continuous) ────────────────────────────────────────

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
/** smoothstep from a to b (a > b allowed: a falling edge). */
export const smoothstep = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** Thresholds of the regime blend, in degrees of solar altitude. */
export const BLEND = {
  /** Sunlit surfaces: B's daylight ramp at and above 20°, the 6° ramp at 6°… */
  golden: [20, 6],
  /** …and the horizon ramp at 0°. */
  horizon: [6, 0],
  /** Then to dusk as the sun goes below the horizon. */
  dusk: [0, -4],
  /** Dusk → moonlight (or near-dark) through nautical twilight. */
  night: [-4, -10],
  /** Direct sun fades over the last degrees above the horizon (long shadows at 3°). */
  sun: [0, 3],
  /** The horizon glow fades as the sun sinks. */
  glow: [-9, 0],
  /** Moonlight fades in over its first degrees above the horizon. */
  moonRise: [0, 10],
} as const;

export interface Weights {
  /** Solar altitude (degrees). */
  e: number;
  /** Ramp blend, each 0…1 and applied in this order: daylight → 6° ramp (golden), → horizon
   * ramp (horizon), → dusk, → moonlight (night). */
  golden: number;
  horizon: number;
  dusk: number;
  night: number;
  /** Lighting: direct sun strength, horizon glow, moonlight (phase × altitude fade). */
  sun: number;
  glow: number;
  moon: number;
}

export function weights(sky: Sky | null): Weights {
  if (!sky) return { e: 90, golden: 0, horizon: 0, dusk: 0, night: 0, sun: 1, glow: 0, moon: 0 };
  const e = sky.sun.altitude;
  return {
    e,
    golden: smoothstep(BLEND.golden[0], BLEND.golden[1], e),
    horizon: smoothstep(BLEND.horizon[0], BLEND.horizon[1], e),
    dusk: smoothstep(BLEND.dusk[0], BLEND.dusk[1], e),
    night: smoothstep(BLEND.night[0], BLEND.night[1], e),
    sun: e > 0 ? smoothstep(BLEND.sun[0], BLEND.sun[1], e) : 0,
    glow: smoothstep(BLEND.glow[0], BLEND.glow[1], e),
    moon: sky.moon.altitude > 0 ? sky.moon.fraction * smoothstep(BLEND.moonRise[0], BLEND.moonRise[1], sky.moon.altitude) : 0,
  };
}

// ── Styles ────────────────────────────────────────────────────────────────

export interface LineSpec {
  width: number;
  opacity: number;
}

export interface RasterStyle {
  ramps: Ramps;
  /** Warm light, neutral shade: the golden ramp is applied per pixel only as far as the pixel
   * receives direct sun (so shadows keep the neutral ramp at golden hour). `warmth` is the
   * golden share of sunlit surfaces at any sun height; `cool` pulls shade toward the dusk
   * tokens in daylight. Both 0 = the token ramps as given. */
  warmth: number;
  cool: number;
  /** Water, per regime (blended like the ramps). */
  water: { daylight: string; golden: string; dusk: string; moonlight: string };
  /** Exposure (layer 1 → t). Day: t of flat open ground in full shade (sky light only) and in
   * full sun; faces turned to the sun climb to 1. */
  day: { shade: number; lit: number };
  /** Dusk (horizon glow, no direct sun). */
  dusk: { shade: number; lit: number };
  /** Night: t of flat ground with no moon (sky glow only) and the range a full, high moon adds. */
  night: { floor: number; moon: number };
  /** Smoothing of the lit surface, as a fraction of the treatment's (a raster can carry finer
   * relief than traced rings). */
  sigma: number;
  /** Sunlit surfaces: replaces BLEND.golden (daylight ramp at and above [0]°, the 6° ramp at
   * [1]°) for this style. Unset in every shipping style. */
  golden?: readonly [number, number];
  /** Multiplies the high-sun printing contrast (render/plate.ts contrastGain). */
  contrast: number;
  /** Graphic styles only: quantise t (thresholds → tone positions), edges anti-aliased. */
  posterise?: { at: number[]; to: number[] };
  /** Contours at rest: primary (the study's chosen levels) and one intermediate real contour
   * between adjacent primaries. CSS px (non-scaling strokes). Every other level is Explore-only. */
  lines: { primary: LineSpec; intermediate: LineSpec };
}

/** Water is the page in every regime: the plate has no frame, and the land rises out of the
 * page as out of the sea (round 10; before it, a matte step off the paper kept a box edge). */
const WATER = { daylight: SEA, golden: SEA, dusk: SEA, moonlight: SEA };

/** B — sage / limestone: the token ramps as given. */
const sage: RasterStyle = {
  ramps: { daylight: DAYLIGHT, golden6: GOLDEN_6, golden0: GOLDEN_0, dusk: DUSK, moonlight: MOONLIGHT },
  warmth: 0,
  cool: 0,
  water: WATER,
  day: { shade: 0.26, lit: 0.74 },
  dusk: { shade: 0.18, lit: 0.62 },
  night: { floor: 0.075, moon: 0.72 },
  sigma: 0.6,
  contrast: 1,
  // Round 8: primary 70% of round 7's width (1.6 → 1.12 px) and 85% of its opacity (0.82 →
  // 0.70); intermediate 55% of the primary's width and 35% of its opacity.
  lines: {
    primary: { width: 1.12, opacity: 0.7 },
    intermediate: { width: 0.62, opacity: 0.245 },
  },
};

/** C — warm/cool relief print: sunlit surfaces carry some golden warmth at every hour, shade
 * leans to the cool dusk tokens; a little more contrast. Same tokens, different weights. */
const relief: RasterStyle = {
  ramps: { daylight: DAYLIGHT, golden6: GOLDEN_6, golden0: GOLDEN_0, dusk: DUSK, moonlight: MOONLIGHT },
  warmth: 0.32,
  cool: 0.4,
  water: WATER,
  day: { shade: 0.22, lit: 0.78 },
  dusk: { shade: 0.16, lit: 0.62 },
  night: { floor: 0.07, moon: 0.74 },
  sigma: 0.6,
  contrast: 1.2,
  lines: {
    primary: { width: 1.05, opacity: 0.66 },
    intermediate: { width: 0.58, opacity: 0.23 },
  },
};

/** D — graphic: the same light quantised into four flat tones, heavier primary contours. */
const graphic: RasterStyle = {
  ...sage,
  day: { shade: 0.24, lit: 0.8 },
  posterise: { at: [0.3, 0.6, 0.86], to: [0.12, 0.45, 0.8, 1] },
  lines: {
    primary: { width: 1.26, opacity: 0.77 },
    intermediate: { width: 0.7, opacity: 0.27 },
  },
};

export type StyleName = "sage" | "relief" | "graphic";
export const STYLES: Record<StyleName, RasterStyle> = { sage, relief, graphic };

// ── Midday study (review aid) ─────────────────────────────────────────────

/** Candidates from the December 2026 midday colour study ("deepforest" shipped as DAYLIGHT;
 * "sage" is the ramp it replaced). Each keeps its own shadow end through the day; the
 * lit end turns from teal toward warm stone as GOLDEN_6 and GOLDEN_0 do, at high-sun chroma.
 * Chosen with `?daylight=<name>` in dev and review builds only (lightState.daylight); the
 * production default is DAYLIGHT whatever the query. */
export interface DaylightVariant {
  label: string;
  ramp: Ramp;
  /** Override of BLEND.golden, if the variant wants a different hand-off to the 6° ramp. */
  golden?: readonly [number, number];
}

export const DAYLIGHT_VARIANTS = {
  /** The previous shipping ramp (round 8), for comparison. */
  sage: { label: "Sage (previous)", ramp: ["#344D48", "#587269", "#84998B", "#B3C2B5", "#DCE2D7", "#EEEDE1"] },
  /** A — warm limestone: the golden ramps' hue path (teal → olive-grey → warm stone) at about
   * half their chroma, so high sun reads as clear white light on pale rock. */
  limestone: { label: "Limestone", ramp: ["#344D48", "#587269", "#949682", "#C6BDA7", "#E6DECC", "#F0EDDF"] },
  /** A+ — limestone with forest shade: the same lit stone, but shadows and lower slopes lean
   * from teal toward a deeper forest green (OKLCH hue ~160, a touch darker and richer),
   * fading out by the upper stops. Shade always takes this ramp, so it holds into golden hour. */
  forest: { label: "Limestone · Forest", ramp: ["#2A483A", "#4E6C5B", "#8B9278", "#C3BBA2", "#E5DDCB", "#F0EDDF"] },
  /** A++ — the same, pushed further: shade at hue ~150, the mid stop olive-green. Shipped. */
  deepforest: { label: "Limestone · Deep forest", ramp: ["#26432C", "#48684E", "#838F71", "#BFBA9E", "#E5DDCA", "#F0EDDF"] },
  /** B — granite: a near-neutral warm grey above the shade, Maine granite in flat noon light.
   * Furthest from the golden ramps, so the hand-off to them starts earlier and runs longer. */
  granite: { label: "Granite", ramp: ["#344D48", "#587269", "#8E968C", "#BFBEB5", "#E2DFD7", "#EFEDE2"], golden: [26, 6] },
  /** C — hay: lightly golden at every hour, an early-afternoon version of GOLDEN_6. */
  hay: { label: "Hay", ramp: ["#344D48", "#587269", "#9A9882", "#CCBEA0", "#EADFC5", "#F3EDDB"] },
} as const satisfies Record<string, DaylightVariant>;

export type DaylightName = keyof typeof DAYLIGHT_VARIANTS;
export const isDaylight = (n: unknown): n is DaylightName => typeof n === "string" && Object.hasOwn(DAYLIGHT_VARIANTS, n);

/** The raster style for a preset, with the high-sun ramp swapped for a study variant if one
 * is given (else the shipping style itself). */
export function styleFor(name: StyleName, daylight?: DaylightName | null): RasterStyle {
  const base = STYLES[name];
  if (!daylight) return base;
  const v: DaylightVariant = DAYLIGHT_VARIANTS[daylight];
  return { ...base, ramps: { ...base.ramps, daylight: v.ramp }, golden: v.golden ?? base.golden };
}

// ── Palette layer ─────────────────────────────────────────────────────────

/** Colour at tone position u ∈ [0, 1] along one ramp: uniform Catmull-Rom through its stops,
 * clamped between neighbouring stops (no overshoot rings). Hits every stop exactly. */
export function sampleRamp(r: Ramp, u: number): RGB {
  const n = r.length - 1;
  const x = clamp01(u) * n;
  const k = Math.min(n - 1, Math.floor(x));
  const f = x - k;
  const P = (i: number) => rgb(r[Math.min(n, Math.max(0, i))]);
  const p0 = P(k - 1), p1 = P(k), p2 = P(k + 1), p3 = P(k + 2);
  const f2 = f * f, f3 = f2 * f;
  const out: RGB = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    const v = 0.5 * (2 * p1[ch] + (-p0[ch] + p2[ch]) * f + (2 * p0[ch] - 5 * p1[ch] + 4 * p2[ch] - p3[ch]) * f2 + (-p0[ch] + 3 * p1[ch] - 3 * p2[ch] + p3[ch]) * f3);
    out[ch] = Math.min(Math.max(p1[ch], p2[ch]), Math.max(Math.min(p1[ch], p2[ch]), v));
  }
  return out;
}

/** The colour at tone position u for this sky. `lit` = 1 for a surface in full direct sun, 0
 * in shade: the low-sun warmth is the sun's, so shade keeps the cool daylight/dusk ramps.
 * Ramps are matched by tone position (6 and 5 stops alike) and blended in OKLab:
 * daylight → 6° ramp (20° → 6°) → horizon ramp (6° → 0°) → dusk (0° → −4°) → moonlight. */
export function rampColor(style: RasterStyle, w: Weights, lit: number, u: number): RGB {
  const R = style.ramps;
  const golden = style.golden ? smoothstep(style.golden[0], style.golden[1], w.e) : w.golden;
  const day = oklab(sampleRamp(R.daylight, u));
  const dusk = oklab(sampleRamp(R.dusk, u));
  let c = mixLab(day, dusk, (1 - lit) * style.cool * (1 - golden));
  const warm = lit * (golden + (1 - golden) * style.warmth);
  if (warm > 0) {
    const g = mixLab(oklab(sampleRamp(R.golden6, u)), oklab(sampleRamp(R.golden0, u)), w.horizon);
    c = mixLab(c, g, warm);
  }
  c = mixLab(c, dusk, w.dusk);
  if (w.night > 0) c = mixLab(c, oklab(sampleRamp(R.moonlight, u)), w.night);
  return fromOklab(c);
}

/** 256-entry RGB lookup of rampColor() for one sky and lit share. */
export function skyLut(style: RasterStyle, w: Weights, lit: number): Uint8ClampedArray {
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) lut.set(rampColor(style, w, lit, i / 255), i * 3);
  return lut;
}

/** 256-entry RGB lookup through one ramp's stops. */
export function rampLut(r: Ramp): Uint8ClampedArray {
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) lut.set(sampleRamp(r, i / 255), i * 3);
  return lut;
}

/** Vector-layer colours for this sky: ground, water and the contour inks. */
export interface Inks {
  ground: string;
  water: string;
  /** Contour ink over light ground… */
  line: string;
  /** …and over dark ground (deep shade): a contour keeps its contrast against what it crosses. */
  lineOnDark: string;
  /** Tone position below which the ground counts as dark (see RenderOptions.toneAt). */
  darkBelow: number;
  /** Opacity factor for lineOnDark: a touch lighter by day (pale on dark reads strong), full at
   * night, where all ground is dark and the night ink is already the pale one. */
  darkOpacity: number;
  /** Multiplies every contour opacity (dim on a moonless night). */
  lineScale: number;
  lines: RasterStyle["lines"];
}

export function inks(style: RasterStyle, w: Weights): Inks {
  let water = mixHex(style.water.daylight, style.water.golden, w.golden);
  water = mixHex(water, style.water.dusk, w.dusk);
  water = mixHex(water, style.water.moonlight, w.night);
  // Day and dusk: a dark, muted version of the active shadow anchor (never black); over deep
  // shade a pale sage from the same sky's ramp. Night: pale silver-sage throughout, dimmer with
  // less moon (unchanged from round 7).
  const dark = mixHex(hex(rampColor(style, w, 0, 0)), "#1A2828", 0.45);
  const light = hex(rampColor(style, w, 0, 0.72));
  const pale = mixHex(MOONLIGHT[4], MOONLIGHT[5], 0.5);
  const line = mixHex(dark, pale, w.night);
  const lineOnDark = mixHex(light, pale, w.night);
  const lineScale = 1 - w.night * (1 - (0.42 + 0.4 * Math.min(1, w.moon)));
  return { ground: hex(rampColor(style, w, 0, 0.4)), water, line, lineOnDark, darkBelow: 0.2, darkOpacity: 0.8 + 0.2 * w.night, lineScale, lines: style.lines };
}

/** Bilinear lookup of a tone grid at grid coordinates (x, y), 0–1. */
export function toneSampler(tone: Uint8Array, cols: number, rows: number): (x: number, y: number) => number {
  return (x, y) => {
    const gx = Math.min(cols - 1, Math.max(0, x - 0.5));
    const gy = Math.min(rows - 1, Math.max(0, y - 0.5));
    const x0 = Math.floor(gx), y0 = Math.floor(gy);
    const x1 = Math.min(cols - 1, x0 + 1), y1 = Math.min(rows - 1, y0 + 1);
    const fx = gx - x0, fy = gy - y0;
    const v = (tone[y0 * cols + x0] * (1 - fx) + tone[y0 * cols + x1] * fx) * (1 - fy) + (tone[y1 * cols + x0] * (1 - fx) + tone[y1 * cols + x1] * fx) * fy;
    return v / 255;
  };
}
