/**
 * The continuous plate (v4): light on the real elevation grid, printed through a tonal ramp.
 *
 * Two separate layers:
 *  1. Lighting (physics). Per cell, from render/shade.ts: direct light = Lambert cosine with cast
 *     shadow for the real sun or moon; sky light = how open the cell is to the sky (cos slope),
 *     brighter toward the sun's side; at dusk, the glow of the horizon the sun has just left, from
 *     its azimuth, without cast shadows. These are combined by weights that are functions of the
 *     sun's altitude and the moon's altitude and phase only, into one value per cell: the tone
 *     position t ∈ [0, 1] (0 = the ramp's shadow anchor, 1 = its highlight). An exposure window
 *     per regime decides how much of the ramp a sky can reach: a moonless night only its very
 *     bottom, a full moon most of it.
 *  2. Palette (art direction). t is looked up in a 6-stop ramp, smoothly interpolated
 *     (Catmull-Rom between stops, no posterising unless a style asks for it). The ramp itself is
 *     a blend of the four token ramps (daylight, golden, dusk, moonlight), again weighted by the
 *     sky alone, so there is never a crossfade between unrelated themes.
 *
 * Shadow geometry is identical in every palette: it comes from layer 1 only. Pure (no DOM, no
 * Node APIs): used by the build (time-neutral first paint), the sheets and the browser worker.
 */
import { castShadows, lambert, type Normals, type Surface } from "./shade.ts";
import type { Sky } from "./sun.ts";
import { contrastGain } from "./plate.ts";
import { activeRamp, rampLut, smoothstep, weights, type RasterStyle } from "./ramp.ts";

export * from "./ramp.ts";

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

// ── Lighting layer → t → pixels ───────────────────────────────────────────

export interface PlateRaster {
  rgba: Uint8ClampedArray;
  /** Pixels. */
  w: number;
  h: number;
  /** Placement in grid units (x, y of the top-left corner; width and height). */
  x: number;
  y: number;
  gw: number;
  gh: number;
}

export interface RasterRequest {
  /** Pixels per grid cell (2 = twice the grid's resolution). */
  scale: number;
  /** Grid-unit window to paint (defaults to the whole grid). */
  crop?: { x: number; y: number; w: number; h: number };
  ve: number;
}

/** Tone position t per cell for this sky (layer 1). Water cells take their land neighbours'
 * values, so the image under the water fill's antialiased edge is the shore's own tone. */
export interface ToneField {
  /** Tone position per cell. */
  t: Float32Array;
  /** Share of direct sun per cell (0 in shade): where golden warmth applies. */
  lit: Float32Array;
}

export function toneField(s: Surface, N: Normals, cell: number, sky: Sky | null, style: RasterStyle, ve: number): ToneField {
  const n = s.cols * s.rows;
  const w = weights(sky);
  const t = new Float32Array(n);
  const lit = new Float32Array(n);
  const az = sky ? sky.sun.azimuth : 0;
  // Sky light: openness (cos slope), and, while the sun is up or just down, brighter on the side
  // facing it (a fill from the sun's azimuth at 45°, no cast shadow). Flat ground = 1.
  const useFill = w.sun > 0 || w.glow > 0;
  const fill = useFill && sky ? lambert(N, az, 45) : null;
  const amb = new Float32Array(n);
  const F = Math.SQRT1_2;
  for (let i = 0; i < n; i++) amb[i] = fill ? 0.6 * N.nz[i] + (0.4 * Math.max(0, fill[i])) / F : N.nz[i] * N.nz[i];

  const daySum = w.sun;
  const restSum = 1 - w.sun;
  if (daySum > 0) {
    const alt = sky ? sky.sun.altitude : 90;
    const L = lambert(N, sky ? az : 0, alt);
    if (sky && alt > 0 && alt < 89) castShadowsSoft(s, cell, { azimuth: az, altitude: alt, ve, cast: true }, L);
    const flat = Math.sin((Math.min(90, Math.max(0.5, alt)) * Math.PI) / 180);
    // No sky (the time-neutral first paint, lit from overhead): a gentler grade, tone by steepness.
    const gain = sky ? Math.max(1, contrastGain(alt) * style.contrast) : 2.6;
    const { shade, lit: litT } = style.day;
    for (let i = 0; i < n; i++) {
      const r = Math.max(0, L[i]) / flat; // 1 = open flat ground
      const rg = r > 0 ? Math.max(0, 1 + (r - 1) * gain) : 0;
      const ts = shade * amb[i] * amb[i];
      lit[i] = daySum * smoothstep(0, 0.35, r);
      // shade → `lit` as the light reaches that of open flat ground; faces turned to it climb to 1
      t[i] = daySum * Math.min(1, ts + (litT - ts) * Math.min(rg, 1) + (1 - litT) * clamp01((rg - 1) / 0.45));
    }
  }
  if (restSum > 0) {
    const night = w.night;
    const glow = (1 - night) * w.glow;
    const G = glow > 0 && sky ? lambert(N, az, 10) : null;
    const gFlat = Math.sin((10 * Math.PI) / 180);
    let M: Float32Array | null = null;
    let mFlat = 1;
    let mGain = 1;
    if (night > 0 && w.moon > 0.005 && sky) {
      const m = sky.moon;
      M = lambert(N, m.azimuth, m.altitude);
      if (m.altitude > 0 && m.altitude < 89) castShadowsSoft(s, cell, { azimuth: m.azimuth, altitude: m.altitude, ve, cast: true }, M);
      mFlat = Math.sin((Math.max(0.5, m.altitude) * Math.PI) / 180);
      mGain = Math.max(1, contrastGain(m.altitude) * style.contrast);
    }
    const { shade: dShade, lit: dLit } = style.dusk;
    const { floor, moon } = style.night;
    for (let i = 0; i < n; i++) {
      let v = 0;
      if (night < 1) {
        const ts = dShade * amb[i] * amb[i];
        const g = G ? Math.max(0, G[i]) / gFlat : 0;
        v += (1 - night) * (ts + (dLit - ts) * w.glow * clamp01(g / 1.6) + (1 - dLit) * 0.5 * w.glow * clamp01((g - 1.6) / 1.4));
      }
      if (night > 0) {
        const nz2 = N.nz[i] * N.nz[i];
        let tn = floor * nz2;
        if (M) {
          const r = Math.max(0, M[i]) / mFlat;
          const rg = r > 0 ? Math.max(0, 1 + (r - 1) * mGain) : 0;
          tn += moon * w.moon * (0.78 * Math.min(rg, 1) + 0.22 * clamp01((rg - 1) / 0.45));
        }
        v += night * tn;
      }
      t[i] += restSum * v;
    }
  }
  fillWater(s, t);
  fillWater(s, lit);
  return { t, lit };
}

/** Direct light = Lambert × cast-shadow visibility. Visibility is the horizon sweep's
 * continuous clearance (0 in shadow, 1 in the open), found cell by cell, so it is softened
 * (one [1 2 1] pass) to keep the shadow edge from stepping on screen at golden hour; the
 * relief (Lambert) itself is not softened. */
function castShadowsSoft(s: Surface, cell: number, light: Parameters<typeof castShadows>[2], L: Float32Array) {
  const flat = Math.sin((light.altitude * Math.PI) / 180);
  const vis = new Float32Array(L.length).fill(flat);
  castShadows(s, cell, light, vis);
  for (let i = 0; i < vis.length; i++) vis[i] = Math.min(1, Math.max(0, vis[i] / flat));
  soften(vis, s.cols, s.rows);
  for (let i = 0; i < L.length; i++) L[i] = Math.max(0, L[i]) * vis[i];
}

/** A [1 2 1]/4 pass in each direction (values clamped at 0 first). */
function soften(L: Float32Array, cols: number, rows: number) {
  const tmp = new Float32Array(L.length);
  for (let i = 0; i < L.length; i++) L[i] = Math.max(0, L[i]);
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      tmp[i] = (L[x > 0 ? i - 1 : i] + 2 * L[i] + L[x < cols - 1 ? i + 1 : i]) / 4;
    }
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      L[i] = (tmp[y > 0 ? i - cols : i] + 2 * tmp[i] + tmp[y < rows - 1 ? i + cols : i]) / 4;
    }
}

/** Water cells take the mean of their land neighbours (a few rings), then the land mean. */
function fillWater(s: Surface, t: Float32Array) {
  const { cols, rows, land } = s;
  const n = cols * rows;
  let sum = 0;
  let cnt = 0;
  const known = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (land[i]) ((known[i] = 1), (sum += t[i]), cnt++);
  const mean = cnt ? sum / cnt : 0.5;
  for (let pass = 0; pass < 3; pass++) {
    const next = known.slice();
    for (let y = 0; y < rows; y++)
      for (let x = 0; x < cols; x++) {
        const i = y * cols + x;
        if (known[i]) continue;
        let a = 0;
        let c = 0;
        if (x > 0 && known[i - 1]) ((a += t[i - 1]), c++);
        if (x < cols - 1 && known[i + 1]) ((a += t[i + 1]), c++);
        if (y > 0 && known[i - cols]) ((a += t[i - cols]), c++);
        if (y < rows - 1 && known[i + cols]) ((a += t[i + cols]), c++);
        if (c) ((t[i] = a / c), (next[i] = 1));
      }
    known.set(next);
  }
  for (let i = 0; i < n; i++) if (!known[i]) t[i] = mean;
}

/** Pixels (layer 2): t bilinearly resampled at `scale` px per cell, posterised if the style
 * asks, looked up in the active ramp. */
export function paint(s: Surface, f: ToneField, sky: Sky | null, style: RasterStyle, req: RasterRequest): PlateRaster {
  const { cols, rows } = s;
  const k = req.scale;
  const c = req.crop ?? { x: 0, y: 0, w: cols, h: rows };
  const x0 = Math.max(0, Math.floor(c.x));
  const y0 = Math.max(0, Math.floor(c.y));
  const x1 = Math.min(cols, Math.ceil(c.x + c.w));
  const y1 = Math.min(rows, Math.ceil(c.y + c.h));
  const W = Math.round((x1 - x0) * k);
  const H = Math.round((y1 - y0) * k);
  const kx = W / (x1 - x0);
  const ky = H / (y1 - y0);
  const { t, lit } = f;
  const lutShade = rampLut(activeRamp(style, weights(sky), 0));
  const lutLit = rampLut(activeRamp(style, weights(sky), 1));
  const post = style.posterise;
  // Graphic styles cut the range this sky can reach (a moonless night reaches only the bottom
  // of the ramp), so the four tones stay four tones at every hour.
  const w = weights(sky);
  const reach = w.sun + (1 - w.sun) * ((1 - w.night) + w.night * (style.night.floor + style.night.moon * w.moon));
  const q = (v: number) => {
    if (!post) return v;
    const u = v / reach;
    let out = post.to[0];
    for (let j = 0; j < post.at.length; j++) out += (post.to[j + 1] - post.to[j]) * smoothstep(post.at[j] - 0.008, post.at[j] + 0.008, u);
    return out * reach;
  };
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let py = 0; py < H; py++) {
    const gy = y0 + (py + 0.5) / ky - 0.5;
    const r0 = Math.min(rows - 1, Math.max(0, Math.floor(gy)));
    const r1 = Math.min(rows - 1, r0 + 1);
    const fy = Math.min(1, Math.max(0, gy - r0));
    for (let px = 0; px < W; px++) {
      const gx = x0 + (px + 0.5) / kx - 0.5;
      const c0 = Math.min(cols - 1, Math.max(0, Math.floor(gx)));
      const c1 = Math.min(cols - 1, c0 + 1);
      const fx = Math.min(1, Math.max(0, gx - c0));
      const a = t[r0 * cols + c0] * (1 - fx) + t[r0 * cols + c1] * fx;
      const b = t[r1 * cols + c0] * (1 - fx) + t[r1 * cols + c1] * fx;
      const v = q(a * (1 - fy) + b * fy);
      const la = lit[r0 * cols + c0] * (1 - fx) + lit[r0 * cols + c1] * fx;
      const lb = lit[r1 * cols + c0] * (1 - fx) + lit[r1 * cols + c1] * fx;
      // warmth belongs to lit surfaces: none in the lower (shaded) part of the ramp
      const d = (la * (1 - fy) + lb * fy) * smoothstep(0.5, 0.78, v);
      const li = Math.round(clamp01(v) * 255) * 3;
      const o = (py * W + px) * 4;
      rgba[o] = lutShade[li] + (lutLit[li] - lutShade[li]) * d;
      rgba[o + 1] = lutShade[li + 1] + (lutLit[li + 1] - lutShade[li + 1]) * d;
      rgba[o + 2] = lutShade[li + 2] + (lutLit[li + 2] - lutShade[li + 2]) * d;
      rgba[o + 3] = 255;
    }
  }
  return { rgba, w: W, h: H, x: x0, y: y0, gw: x1 - x0, gh: y1 - y0 };
}
