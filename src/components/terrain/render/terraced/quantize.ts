/**
 * Terraced relief, stage 1: DEM → smoothed field → six discrete shelves.
 *
 * The real elevation grid (elevation.bin: Int16 decimetres, −32768 = water / NoData) is smoothed
 * once with the pipeline's land-only normalised Gaussian (render/shade.ts `surface`), so water
 * never drags the coast down and stays water (NaN). The smoothed field is then quantised into
 * TIERS shelves through a fixed per-landscape domain (TerraceSpec): normalised
 * v = clamp((m − lo) / (hi − lo)) ^ gamma, tier = number of thresholds ≤ v. Smoothing happens
 * before quantisation, never after; nothing here depends on time, so the shelves are stable.
 *
 * Mapping back to DEM units: tier k covers lo + (hi − lo) · thresholds[k−1] ^ (1/gamma) metres
 * up to the next boundary (see `boundaryMetres`).
 */
import { surface } from "../shade.ts";
import { STEP_OF_FRAME, TIERS, WATER, type Field, type Placement, type TerraceSpec, type TierGrid } from "./types.ts";

const EPS = 1e-9;

/** 0…1 (clamped) in the spec's fixed domain; NaN (water) stays NaN. */
export function normalize(m: number, spec: TerraceSpec): number {
  if (m !== m) return NaN;
  const span = spec.hi - spec.lo;
  let v = span > 0 ? (m - spec.lo) / span : 0;
  v = v < 0 ? 0 : v > 1 ? 1 : v;
  return spec.gamma === 1 ? v : Math.pow(v, spec.gamma);
}

/** Shelf 0…5 of an elevation in metres; WATER for NaN. */
export function tierOf(m: number, spec: TerraceSpec): number {
  if (m !== m) return WATER;
  const v = normalize(m, spec) + EPS;
  const th = spec.thresholds;
  let t = 0;
  for (let k = 0; k < th.length && k < TIERS - 1; k++) if (th[k] <= v) t = k + 1;
  return t;
}

/** The elevation (metres) of each tier boundary: entry k−1 is where tier k begins. A value at or
 * above it (within float rounding) belongs to tier ≥ k. Used by the rasteriser to find exact
 * contour crossings without re-normalising every sample. */
export function boundaryMetres(spec: TerraceSpec): Float64Array {
  const out = new Float64Array(TIERS - 1);
  for (let k = 0; k < TIERS - 1; k++) {
    const th = spec.thresholds[k];
    const v = spec.gamma === 1 ? th : Math.pow(th, 1 / spec.gamma);
    out[k] = spec.lo + (spec.hi - spec.lo) * v - EPS * Math.max(1, Math.abs(spec.hi - spec.lo));
  }
  return out;
}

/** Decimetres → metres, NODATA → NaN, land-only Gaussian of `sigma` cells (0 = none). */
export function field(data: Int16Array, cols: number, rows: number, sigma: number): Field {
  const s = surface({ cols, rows, data }, sigma);
  const h = s.z;
  for (let i = 0; i < h.length; i++) if (!s.land[i]) h[i] = NaN;
  return { cols, rows, h };
}

/**
 * Land-aware bilinear sampler over a Field. Land vs water: the land mask, softened once with a
 * [1 2 1]² kernel (σ ≈ 0.7 cell) and interpolated bilinearly, is ≥ ½ — a smooth coastline
 * through the cell edges instead of the raw cell staircase (features under ~2 × 2 cells, which
 * the pipeline also drops, go). Elevation: the land-renormalised bilinear mean of the raw
 * field, so water never pulls the shore down. Returns NaN for water.
 * Grid position (x, y); cell (c, r) is centred at (c + .5, r + .5).
 */
export class Sampler {
  readonly cols: number;
  readonly rows: number;
  /** per cell: elevation × land (0 on water), the land indicator, and the softened mask */
  readonly hl: Float32Array;
  readonly l: Float32Array;
  readonly lm: Float32Array;
  /** softened land weight of the last `at` call (≥ ½: land) */
  lw = 0;
  constructor(f: Field) {
    const { cols, rows } = f;
    this.cols = cols;
    this.rows = rows;
    const n = cols * rows;
    this.hl = new Float32Array(n);
    this.l = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const v = f.h[i];
      if (v === v) {
        this.hl[i] = v;
        this.l[i] = 1;
      }
    }
    this.lm = softMask(this.l, cols, rows);
  }
  at(x: number, y: number): number {
    const { cols, rows, hl, l, lm } = this;
    if (x < 0 || y < 0 || x > cols || y > rows) {
      this.lw = 0;
      return NaN;
    }
    let gx = x - 0.5;
    let gy = y - 0.5;
    gx = gx < 0 ? 0 : gx > cols - 1 ? cols - 1 : gx;
    gy = gy < 0 ? 0 : gy > rows - 1 ? rows - 1 : gy;
    const x0 = Math.min(Math.floor(gx), Math.max(0, cols - 2));
    const y0 = Math.min(Math.floor(gy), Math.max(0, rows - 2));
    const x1 = Math.min(cols - 1, x0 + 1);
    const y1 = Math.min(rows - 1, y0 + 1);
    const fx = gx - x0;
    const fy = gy - y0;
    const i00 = y0 * cols + x0, i10 = y0 * cols + x1, i01 = y1 * cols + x0, i11 = y1 * cols + x1;
    const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
    const lw = w00 * lm[i00] + w10 * lm[i10] + w01 * lm[i01] + w11 * lm[i11];
    this.lw = lw;
    if (lw < LAND_AT) return NaN;
    const wl = w00 * l[i00] + w10 * l[i10] + w01 * l[i01] + w11 * l[i11];
    if (wl < 1e-6) return NaN;
    return (w00 * hl[i00] + w10 * hl[i10] + w01 * hl[i01] + w11 * hl[i11]) / wl;
  }
}

/** Softened-mask level that counts as land. */
export const LAND_AT = 0.5 - 1e-6;

/** The land mask blurred once by [1 2 1]/4 in each direction (edges clamped). */
export function softMask(l: Float32Array, cols: number, rows: number): Float32Array {
  const t = new Float32Array(cols * rows);
  const o = new Float32Array(cols * rows);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      t[i] = 0.25 * l[y * cols + Math.max(0, x - 1)] + 0.5 * l[i] + 0.25 * l[y * cols + Math.min(cols - 1, x + 1)];
    }
  }
  for (let y = 0; y < rows; y++) {
    const ya = Math.max(0, y - 1) * cols, yb = Math.min(rows - 1, y + 1) * cols;
    for (let x = 0; x < cols; x++) o[y * cols + x] = 0.25 * t[ya + x] + 0.5 * t[y * cols + x] + 0.25 * t[yb + x];
  }
  return o;
}

/** Tier per sub-sample: the field sampled (land-aware bilinear) at each sub-sample centre. */
export function tierGrid(f: Field, spec: TerraceSpec, sub: number): TierGrid {
  const W = f.cols * sub;
  const H = f.rows * sub;
  const tiers = new Uint8Array(W * H);
  const s = new Sampler(f);
  const b = boundaryMetres(spec);
  for (let j = 0; j < H; j++) {
    const y = (j + 0.5) / sub;
    for (let i = 0; i < W; i++) {
      const m = s.at((i + 0.5) / sub, y);
      if (m !== m) {
        tiers[j * W + i] = WATER;
        continue;
      }
      let t = 0;
      while (t < TIERS - 1 && m >= b[t]) t++;
      tiers[j * W + i] = t;
    }
  }
  return { cols: f.cols, rows: f.rows, sub, tiers };
}

/** Robust fixed domain over the framed rectangle: lo = max(0, 1st percentile of land), hi = 99.5th
 * percentile (rejecting only incidental spikes), linear, even thresholds, σ 1, and the shelf step
 * from the frame so the riser keeps the approved proportion to the plate. */
export function defaultSpec(f: Field, rect: Placement, frameH: number): TerraceSpec {
  const x0 = Math.max(0, Math.floor(rect.x)), x1 = Math.min(f.cols, Math.ceil(rect.x + rect.w));
  const y0 = Math.max(0, Math.floor(rect.y)), y1 = Math.min(f.rows, Math.ceil(rect.y + rect.h));
  const vals: number[] = [];
  for (let y = y0; y < y1; y++) {
    const cy = y + 0.5;
    if (cy < rect.y || cy > rect.y + rect.h) continue;
    for (let x = x0; x < x1; x++) {
      const cx = x + 0.5;
      if (cx < rect.x || cx > rect.x + rect.w) continue;
      const v = f.h[y * f.cols + x];
      if (v === v) vals.push(v);
    }
  }
  const sorted = Float64Array.from(vals).sort();
  const pct = (p: number) => {
    if (!sorted.length) return 0;
    const k = (sorted.length - 1) * p;
    const i = Math.floor(k);
    const j = Math.min(sorted.length - 1, i + 1);
    return sorted[i] + (sorted[j] - sorted[i]) * (k - i);
  };
  const lo = Math.max(0, pct(0.01));
  let hi = pct(0.995);
  if (!(hi > lo)) hi = lo + 1;
  return {
    lo,
    hi,
    gamma: 1,
    thresholds: [1 / 6, 2 / 6, 3 / 6, 4 / 6, 5 / 6],
    sigma: 1,
    step: STEP_OF_FRAME * frameH,
  };
}
