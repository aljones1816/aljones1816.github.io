/**
 * The continuous plate's palette layer (render/palette.ts has the lighting layer): the colour
 * tokens, the four token ramps, the sky weights that blend them, the treatments' exposure and
 * line settings, and the ramp lookup. Small and pure, so the live chunk can colour the vector
 * layer without the lighting code (which runs in the worker).
 */
import type { Sky } from "./sun.ts";

// ── Tokens ────────────────────────────────────────────────────────────────

export const SITE = { paper: "#F1EFE6", ink: "#293D3E", oxide: "#A4513B" } as const;

/** Shadow → highlight. */
export type Ramp = [string, string, string, string, string, string];

export const DAYLIGHT: Ramp = ["#344D48", "#587269", "#84998B", "#B3C2B5", "#DCE2D7", "#EEEDE1"];
export const GOLDEN: Ramp = ["#4A4941", "#716454", "#9B795F", "#BD9875", "#DCC3A0", "#F0E2C9"];
export const DUSK: Ramp = ["#293E42", "#3E5859", "#637B78", "#899C94", "#B5C1B5", "#D8DCD0"];
export const MOONLIGHT: Ramp = ["#172C32", "#263F45", "#405C60", "#68817F", "#A2B4AA", "#D1D9CC"];

export interface Ramps {
  daylight: Ramp;
  golden: Ramp;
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
const mixRamp = (a: Ramp, b: Ramp, t: number) => a.map((c, i) => mixHex(c, b[i], t)) as Ramp;

// ── Sky → weights (all continuous) ────────────────────────────────────────

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
/** smoothstep from a to b (a > b allowed: a falling edge). */
export const smoothstep = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** Thresholds of the regime blend, in degrees of solar altitude. */
export const BLEND = {
  /** Daylight ramp above `golden[1]`, fully golden below `golden[0]`. */
  golden: [3, 15],
  /** Golden → dusk as the sun crosses the horizon. */
  dusk: [1, -3],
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
  /** Ramp blend: golden, dusk and night amounts (each 0…1, applied in that order). */
  golden: number;
  dusk: number;
  night: number;
  /** Lighting: direct sun strength, horizon glow, moonlight (phase × altitude fade). */
  sun: number;
  glow: number;
  moon: number;
}

export function weights(sky: Sky | null): Weights {
  if (!sky) return { e: 90, golden: 0, dusk: 0, night: 0, sun: 1, glow: 0, moon: 0 };
  const e = sky.sun.altitude;
  return {
    e,
    golden: 1 - smoothstep(BLEND.golden[0], BLEND.golden[1], e),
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
  /** Multiplies the high-sun printing contrast (render/plate.ts contrastGain). */
  contrast: number;
  /** Graphic styles only: quantise t (thresholds → tone positions), edges anti-aliased. */
  posterise?: { at: number[]; to: number[] };
  /** Contours: primary (the study's chosen levels), secondary (index), fine (the rest, gentle
   * ground only at rest). CSS px (non-scaling strokes). */
  lines: { primary: LineSpec; secondary: LineSpec; fine: LineSpec };
}

const WATER = { daylight: DAYLIGHT[5], golden: DAYLIGHT[5], dusk: DUSK[4], moonlight: MOONLIGHT[0] };

/** B — sage / limestone: the token ramps as given. */
const sage: RasterStyle = {
  ramps: { daylight: DAYLIGHT, golden: GOLDEN, dusk: DUSK, moonlight: MOONLIGHT },
  warmth: 0,
  cool: 0,
  water: WATER,
  day: { shade: 0.26, lit: 0.74 },
  dusk: { shade: 0.18, lit: 0.62 },
  night: { floor: 0.075, moon: 0.72 },
  sigma: 0.6,
  contrast: 1,
  lines: {
    primary: { width: 1.6, opacity: 0.82 },
    secondary: { width: 0.9, opacity: 0.45 },
    fine: { width: 0.7, opacity: 0.25 },
  },
};

/** C — warm/cool relief print: sunlit surfaces carry some golden warmth at every hour, shade
 * leans to the cool dusk tokens; a little more contrast. Same tokens, different weights. */
const relief: RasterStyle = {
  ramps: { daylight: DAYLIGHT, golden: GOLDEN, dusk: DUSK, moonlight: MOONLIGHT },
  warmth: 0.32,
  cool: 0.4,
  water: WATER,
  day: { shade: 0.22, lit: 0.78 },
  dusk: { shade: 0.16, lit: 0.62 },
  night: { floor: 0.07, moon: 0.74 },
  sigma: 0.6,
  contrast: 1.2,
  lines: {
    primary: { width: 1.5, opacity: 0.78 },
    secondary: { width: 0.85, opacity: 0.4 },
    fine: { width: 0.65, opacity: 0.22 },
  },
};

/** D — graphic: the same light quantised into four flat tones, heavier primary contours. */
const graphic: RasterStyle = {
  ...sage,
  day: { shade: 0.24, lit: 0.8 },
  posterise: { at: [0.3, 0.6, 0.86], to: [0.12, 0.45, 0.8, 1] },
  lines: {
    primary: { width: 1.8, opacity: 0.9 },
    secondary: { width: 1.0, opacity: 0.55 },
    fine: { width: 0.6, opacity: 0.2 },
  },
};

export type StyleName = "sage" | "relief" | "graphic";
export const STYLES: Record<StyleName, RasterStyle> = { sage, relief, graphic };

// ── Palette layer ─────────────────────────────────────────────────────────

/** The ramp for this sky: daylight → golden → dusk → moonlight by the sky's weights. `lit`
 * = 1 for a surface in full direct sun, 0 in shade (golden warmth is the sun's, not the sky's). */
export function activeRamp(style: RasterStyle, w: Weights, lit = 1): Ramp {
  const R = style.ramps;
  const golden = lit * (w.golden + (1 - w.golden) * style.warmth);
  const shade = mixRamp(R.daylight, R.dusk, (1 - lit) * style.cool * (1 - w.golden));
  let r = mixRamp(shade, R.golden, golden);
  r = mixRamp(r, R.dusk, w.dusk);
  return mixRamp(r, R.moonlight, w.night);
}

/** 256-entry RGB lookup through the 6 stops (uniform Catmull-Rom, clamped). */
export function rampLut(r: Ramp): Uint8ClampedArray {
  const P = r.map(rgb);
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const u = (i / 255) * 5;
    const k = Math.min(4, Math.floor(u));
    const f = u - k;
    const p0 = P[Math.max(0, k - 1)];
    const p1 = P[k];
    const p2 = P[k + 1];
    const p3 = P[Math.min(5, k + 2)];
    const f2 = f * f;
    const f3 = f2 * f;
    for (let ch = 0; ch < 3; ch++) {
      const v =
        0.5 * (2 * p1[ch] + (-p0[ch] + p2[ch]) * f + (2 * p0[ch] - 5 * p1[ch] + 4 * p2[ch] - p3[ch]) * f2 + (-p0[ch] + 3 * p1[ch] - 3 * p2[ch] + p3[ch]) * f3);
      // keep between the neighbouring stops (no overshoot rings)
      const lo = Math.min(p1[ch], p2[ch]);
      const hi = Math.max(p1[ch], p2[ch]);
      lut[i * 3 + ch] = Math.min(hi, Math.max(lo, v));
    }
  }
  return lut;
}

/** Vector-layer colours for this sky: ground, water and the contour inks. */
export interface Inks {
  ground: string;
  water: string;
  line: string;
  /** Multiplies every contour opacity (dim on a moonless night). */
  lineScale: number;
  lines: RasterStyle["lines"];
}

export function inks(style: RasterStyle, w: Weights): Inks {
  const r = activeRamp(style, w, 0);
  let water = mixHex(style.water.daylight, style.water.golden, w.golden);
  water = mixHex(water, style.water.dusk, w.dusk);
  water = mixHex(water, style.water.moonlight, w.night);
  // Day and dusk: a dark, muted version of the active shadow anchor (never black). Night: pale
  // silver-sage, dimmer with less moon.
  const dark = mixHex(r[0], "#1A2828", 0.45);
  const pale = mixHex(MOONLIGHT[4], MOONLIGHT[5], 0.5);
  const line = mixHex(dark, pale, w.night);
  const lineScale = 1 - w.night * (1 - (0.42 + 0.4 * Math.min(1, w.moon)));
  return { ground: r[2], water, line, lineScale, lines: style.lines };
}

