/**
 * Cut paper: a study as thin sheets of coloured paper stacked along its contours, seen from
 * straight above, each casting its shadow on the ones below (pure; shared by the browser worker,
 * the page's no-worker fallback and the build's static.svg).
 *
 *   sheets (cached per study, scale and view): which sheet each pixel lies on, with the edges
 *          and the shoreline antialiased from the surface's own slope
 *   draw   (per sky): shadows swept across the sheets from the real sun or moon, then colour
 *
 * Time only changes the light and the colour; the sheets never move.
 */
import { SITE_PAPER_HEX } from "../paper.ts";
import type { Sky } from "../sun.ts";
import { skyLight } from "../terraced/light.ts";
import { fromOklab, hexRgb, toOklab } from "../terraced/palettes.ts";
import type { Placement, RGB, TerraceImage } from "../terraced/types.ts";
import { HEIGHT_MAX, LAND_MAX, type Layers } from "./data.ts";
import { NIGHT_RAMP, type CutSpec } from "./studies.ts";

export interface Sheets {
  w: number;
  h: number;
  scale: number;
  place: Placement;
  /** The upper sheet at this pixel (0 = the lowest) and how much of the pixel it covers; the
   * rest is the sheet below. */
  top: Uint8Array;
  cover: Uint8Array;
  /** Share of the pixel that is land. */
  land: Uint8Array;
  /** The ground's own height at each pixel, in sheets and unstepped (0 off the plate): what the
   * mountains' shadows are cast from and fall on (cast()). */
  z: Float32Array;
  /** Off the land: 0 where the plate's outline has trimmed ground away (a mountain's shadow ends
   * there), 1 open sea that takes the mountains' shadows (CutSpec.sea), 2 water that lets them
   * pass but does not show them. */
  sea: Uint8Array;
  /** The surface the sheets were cut from: the slopes' own light is worked out on it (relief()). */
  from: Layers;
}

/** Quadratic B-spline taps for each output pixel: smooth edges from the half-resolution heights. */
function splineTaps(n: number, start: number, scale: number, perUnit: number, size: number) {
  const at = new Int32Array(n * 3);
  const wt = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const p = (start + (i + 0.5) / scale) * perUnit - 0.5;
    const c = Math.round(p);
    const f = p - c;
    const w = [0.5 * (0.5 - f) ** 2, 0.75 - f * f, 0.5 * (0.5 + f) ** 2];
    for (let k = 0; k < 3; k++) {
      at[i * 3 + k] = Math.min(size - 1, Math.max(0, c + k - 1));
      wt[i * 3 + k] = w[k];
    }
  }
  return { at, wt };
}

/** A row reader: the grid interpolated at every output pixel of one output row. */
function sampler(g: Uint8Array | Uint16Array | Float32Array, cols: number, rows: number, perUnit: number, view: Placement, scale: number, w: number, h: number, k: number) {
  const X = splineTaps(w, view.x, scale, perUnit, cols);
  const Y = splineTaps(h, view.y, scale, perUnit, rows);
  // Horizontally interpolated source rows, kept for the three the current output row needs.
  const cache = new Map<number, Float32Array>();
  const line = (r: number) => {
    let a = cache.get(r);
    if (!a) {
      a = new Float32Array(w);
      const o = r * cols;
      for (let x = 0, t = 0; x < w; x++, t += 3) a[x] = (g[o + X.at[t]] * X.wt[t] + g[o + X.at[t + 1]] * X.wt[t + 1] + g[o + X.at[t + 2]] * X.wt[t + 2]) * k;
      cache.set(r, a);
      for (const q of cache.keys()) if (q < r - 3) cache.delete(q);
    }
    return a;
  };
  return (y: number, out: Float32Array) => {
    const t = Math.min(h - 1, Math.max(0, y)) * 3;
    const a = line(Y.at[t]), b = line(Y.at[t + 1]), c = line(Y.at[t + 2]);
    const wa = Y.wt[t], wb = Y.wt[t + 1], wc = Y.wt[t + 2];
    for (let x = 0; x < w; x++) out[x] = a[x] * wa + b[x] * wb + c[x] * wc;
  };
}

/** `whole`: all the land there is (Explore); otherwise the plate trimmed to its outline. */
export function sheets(d: Layers, spec: CutSpec, scale: number, view: Placement, whole = false): Sheets {
  const w = Math.max(1, Math.round(view.w * scale));
  const h = Math.max(1, Math.round(view.h * scale));
  const N = spec.layers;
  const height = sampler(d.height, d.hCols, d.hRows, d.factor / 2, view, scale, w, h, N / HEIGHT_MAX);
  const shore = sampler(whole ? d.land : d.rest, d.cols, d.rows, d.factor, view, scale, w, h, 1 / LAND_MAX);
  const top = new Uint8Array(w * h);
  const cover = new Uint8Array(w * h).fill(255);
  const land = new Uint8Array(w * h);
  const z = new Float32Array(w * h);
  const sea = new Uint8Array(w * h);
  const real = whole ? null : sampler(d.land, d.cols, d.rows, d.factor, view, scale, w, h, 1 / LAND_MAX);
  const rl = new Float32Array(w);
  // Three rows of each, for the slope: distance to an edge in pixels = value / |gradient|.
  let u = [0, 1, 2].map(() => new Float32Array(w));
  let c = [0, 1, 2].map(() => new Float32Array(w));
  for (let i = 0; i < 3; i++) {
    height(i - 1, u[i]);
    shore(i - 1, c[i]);
  }
  for (let y = 0; y < h; y++) {
    const [ua, ub, uc] = u;
    const [ca, cb, cc] = c;
    real?.(y, rl);
    for (let x = 0, o = y * w; x < w; x++, o++) {
      const l = x ? x - 1 : 0;
      const r = x < w - 1 ? x + 1 : x;
      const e = cb[x] - 0.5;
      const gc = Math.hypot(cb[r] - cb[l], cc[x] - ca[x]) / 2;
      const a = e / Math.max(gc, 1e-3) + 0.5;
      if (a <= 0) {
        sea[o] = real && rl[x] >= 0.5 ? 0 : spec.sea ? 1 : 2;
        continue; // water
      }
      land[o] = a >= 1 ? 255 : a * 255;
      const v = ub[x];
      z[o] = (v < 0 ? 0 : v > N ? N : v) * (a >= 1 ? 1 : a);
      const near = Math.round(v);
      const gu = Math.hypot(ub[r] - ub[l], uc[x] - ua[x]) / 2;
      const q = (v - near) / Math.max(gu, 1e-4) + 0.5;
      if (near > 0 && near < N && q > 0 && q < 1) {
        top[o] = near;
        cover[o] = q * 255;
      } else top[o] = Math.min(N - 1, Math.max(0, Math.floor(v)));
    }
    u = [ub, uc, ua];
    c = [cb, cc, ca];
    height(y + 2, u[2]);
    shore(y + 2, c[2]);
  }
  return { w, h, scale, place: { x: view.x, y: view.y, w: w / scale, h: h / scale }, from: d, top, cover, land, z, sea };
}

/** The tallest a shadow can stand over open water, in sheets. A trimmed edge is the whole stack
 * high; at its true height its shadow on the page would outweigh every shadow in the hills. */
const SHORE = 2;

/**
 * How dark each pixel is in the light from `azimuth`, added into `out` × `weight`. One sweep away
 * from the light: each pixel takes the shadow's height from the pixel up-light of it (between
 * two, so its edges soften with distance as real ones do), less the fall over that step. Rows are
 * visited from the light's side, so only one earlier row is needed.
 */
function sweep(s: Sheets, step: number, azimuth: number, tan: number, weight: number, out: Float32Array, lit: Float32Array | null) {
  const { w, h, top, cover, land } = s;
  const a = (azimuth * Math.PI) / 180;
  const dx = Math.sin(a);
  const dy = -Math.cos(a);
  const m = Math.max(Math.abs(dx), Math.abs(dy));
  const sx = dx < 0 ? -1 : 1;
  const sy = dy < 0 ? -1 : 1;
  const fx = Math.abs(dx) / m; // the up-light pixel, along x and y (one of them is 1)
  const fy = Math.abs(dy) / m;
  const fall = tan / (m * step * s.scale); // sheets per sweep step
  // Heights and shadow tops of the row up-light and of this one, padded by one each side.
  let P = new Float32Array(w + 2);
  let Q = new Float32Array(w + 2);
  let Hp = new Float32Array(w + 2);
  let H = new Float32Array(w + 2);
  for (let j = 0; j < h; j++) {
    const y = sy < 0 ? j : h - 1 - j;
    const o = y * w;
    for (let x = 0; x < w; x++) H[x + 1] = ((top[o + x] + cover[o + x] / 255) * land[o + x]) / 255;
    H[0] = H[1];
    H[w + 1] = H[w];
    if (!j) {
      P.set(H);
      Hp.set(H);
    }
    Q[0] = H[0];
    Q[w + 1] = H[w + 1];
    for (let i = 0; i < w; i++) {
      const x = sx < 0 ? i + 1 : w - i;
      const n = x + sx;
      // Steep in y: between (x, up row) and (n, up row). Steep in x: between (n, this row) and
      // (n, up row).
      let v: number, hu: number;
      if (fy >= fx) {
        v = P[x] + (P[n] - P[x]) * fx;
        hu = Hp[x] + (Hp[n] - Hp[x]) * fx;
      } else {
        v = Q[n] + (P[n] - Q[n]) * fy;
        hu = H[n] + (Hp[n] - H[n]) * fy;
      }
      v -= fall;
      const z = H[x];
      if (v > SHORE && !land[o + x - 1]) v = SHORE;
      Q[x] = v > z ? v : z;
      const k = o + x - 1;
      const d = (v - z) * 2.2; // full depth within half a sheet
      if (d > 0) out[k] += (d > 1 ? 1 : d) * weight;
      if (lit && z > hu) lit[k] = z - hu > 1 ? 1 : z - hu;
    }
    let t = P;
    P = Q;
    Q = t;
    t = Hp;
    Hp = H;
    H = t;
  }
}

/** How far a shadow's edge has softened by the time it has run this many grid units from the
 * ridge that threw it (in grid units of height either side of the edge), and where it thins out:
 * crisp at the foot of the ridge, feathered and lighter far out, as long evening shadows are. */
const EDGE = 0.3;
const SPREAD = 0.02;
const REACH: [number, number] = [18, 110];
const THIN = 0.5;

/**
 * The shadows the mountains throw, at the plate's own resolution: how deep in shadow each pixel
 * is (0…1) in the light from `azimuth`, added into `out` × `weight`. The same sweep as sweep(),
 * over the ground's unstepped height at `relief` grid units for the whole stack, carrying with
 * the shadow's height how far it has run since it left the ground.
 */
function cast(s: Sheets, relief: number, layers: number, azimuth: number, tan: number, weight: number, out: Float32Array) {
  const { w, h, z, land, sea } = s;
  const a = (azimuth * Math.PI) / 180;
  const dx = Math.sin(a);
  const dy = -Math.cos(a);
  const m = Math.max(Math.abs(dx), Math.abs(dy));
  const sx = dx < 0 ? -1 : 1;
  const sy = dy < 0 ? -1 : 1;
  const fx = Math.abs(dx) / m;
  const fy = Math.abs(dy) / m;
  const run = 1 / (m * s.scale); // grid units along the light per sweep step
  const fall = tan * run;
  const k = relief / layers;
  const steep = fy >= fx;
  const f = steep ? fx : fy;
  const [r0, r1] = REACH;
  // Shadow tops and runs of the row up-light and of this one, padded by one each side.
  let P = new Float32Array(w + 2);
  let Q = new Float32Array(w + 2);
  let Pu = new Float32Array(w + 2);
  let Qu = new Float32Array(w + 2);
  for (let j = 0; j < h; j++) {
    const y = sy < 0 ? j : h - 1 - j;
    const o = y * w - 1;
    if (!j) for (let x = 1; x <= w; x++) P[x] = z[o + x] * k;
    Q[0] = Q[w + 1] = 0;
    Qu[0] = Qu[w + 1] = 0;
    for (let i = 0; i < w; i++) {
      const x = sx < 0 ? i + 1 : w - i;
      const n = x + sx;
      const p = o + x;
      let v: number, u: number;
      if (steep) {
        v = P[x] + (P[n] - P[x]) * f;
        u = Pu[x] + (Pu[n] - Pu[x]) * f;
      } else {
        v = Q[n] + (P[n] - Q[n]) * f;
        u = Qu[n] + (Pu[n] - Qu[n]) * f;
      }
      v -= fall;
      u += run;
      const g = z[p] * k;
      const off = land[p] ? 1 : sea[p];
      if (v <= g || !off) {
        Q[x] = g;
        Qu[x] = 0;
        continue;
      }
      Q[x] = v;
      Qu[x] = u;
      if (off === 2) continue;
      let c = (v - g) / (EDGE + u * SPREAD);
      if (c > 1) c = 1;
      if (u > r0) c *= u >= r1 ? 1 - THIN : 1 - THIN * ((u - r0) / (r1 - r0));
      out[p] += c * c * (3 - 2 * c) * weight;
    }
    let t = P;
    P = Q;
    Q = t;
    t = Pu;
    Pu = Qu;
    Qu = t;
  }
}

/**
 * The slopes' own light, which the sheets' hairline shadows are too fine to carry: for each cell
 * of the height grid, how it is turned to the light against level ground (-1 turned away, 0
 * level, 1 squarely lit), × SLOPE. Added into `out` × `weight`.
 */
function relief(d: Layers, height: number, azimuth: number, tan: number, weight: number, out: Float32Array) {
  const { hCols: w, hRows: h, height: H } = d;
  const k = (height * d.factor) / 2 / HEIGHT_MAX; // height values in cells of this grid
  const a = (azimuth * Math.PI) / 180;
  const lx = Math.sin(a);
  const ly = -Math.cos(a);
  for (let y = 0; y < h; y++) {
    const yn = y > 0 ? y - 1 : y;
    const ys = y < h - 1 ? y + 1 : y;
    for (let x = 0; x < w; x++) {
      const o = y * w + x;
      const gx = ((H[y * w + (x < w - 1 ? x + 1 : x)] - H[y * w + (x ? x - 1 : x)]) * k) / 2;
      const gy = ((H[ys * w + x] - H[yn * w + x]) * k) / 2;
      // Lambert against level ground: (sin alt - slope · light · cos alt) / |normal| / sin alt.
      const q = (1 - (gx * lx + gy * ly) / tan) / Math.sqrt(1 + gx * gx + gy * gy) - 1;
      out[o] += (q > 1 ? 1 : q < -1 ? -1 : q) * SLOPE * weight;
    }
  }
}

const PAGE = hexRgb(SITE_PAPER_HEX);

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const mix = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i] - v) * t) as [number, number, number];

/** `n` colours evenly along a ramp of hex stops, in OKLab. */
function along(ramp: string[], n: number) {
  const lab = ramp.map((c) => toOklab(hexRgb(c)));
  return Array.from({ length: n }, (_, i) => {
    const p = n > 1 ? (i / (n - 1)) * (lab.length - 1) : 0;
    const k = Math.min(lab.length - 2, Math.floor(p));
    return mix(lab[k], lab[k + 1], p - k);
  });
}

/** Shadows are drawn for a sun kept between about 20° and 47°: a real 3° sun would lay every
 * sheet's shadow across the whole plate, and a real summer noon would show none. Longer still
 * means lower. */
export const displayTan = (altitude: number) => Math.tan(((20 + 0.3 * Math.max(0, altitude)) * Math.PI) / 180);

/** The mountains' own shadows follow the real sun further down: drawn for a sun between about
 * 9° (at the horizon, shadows some six times the height that throws them) and 46°, so evening
 * shadows run long across the land the way they do on the ground. */
export const reachTan = (altitude: number) => Math.tan(((9 + 37 * (1 - Math.exp(-Math.max(0, altitude) / 30))) * Math.PI) / 180);

/** A colour in full shadow (OKLab): darker, a little greyer, and turned towards the sky's blue,
 * so shaded paper is still that paper. Evening shadows go violet against the amber light; after
 * dark they are shallower, as moonlight leaves them. */
function shaded(c: number[], warm: number, night: number): [number, number, number] {
  const depth = 0.4 + 0.03 * warm - 0.12 * night;
  const keep = 0.55 - 0.2 * warm; // how much of the paper's own warmth survives
  return [c[0] * (1 - depth), c[1] * (keep + 0.2) - 0.004 + 0.008 * warm, c[2] * keep - 0.026 - 0.008 * warm + 0.012 * night];
}

/** Colours of the sheets for a sky (null: the build's plain daylight), in the light and in full
 * shadow, and the page under a shadow on the sea. */
export function colours(spec: CutSpec, sky: Sky | null): { sheets: RGB[]; shade: RGB[]; sea: RGB; warm: number; night: number } {
  const night = sky?.night ?? 0;
  const alt = sky?.sun.altitude ?? 45;
  // Low sun: the light goes amber. Gone again as night comes on.
  const warm = (1 - smooth(1, 16, alt)) * smooth(-7, -1, alt) * (1 - night);
  const day = along(spec.ramp, spec.layers);
  const dark = along(NIGHT_RAMP, spec.layers);
  const lab = day.map((c, i) => {
    const amber: [number, number, number] = [c[0] - 0.02, c[1] + 0.03 * (1 - smooth(0, 0.09, c[1])), c[2] + 0.006]; // rock already red stays put
    return mix(mix(c, amber, warm), dark[i], night);
  });
  const page = toOklab(PAGE);
  return { sheets: lab.map(fromOklab), shade: lab.map((c) => fromOklab(shaded(c, warm, night))), sea: fromOklab(mix(page, shaded(page, warm, night), WATER)), warm, night };
}

/** How much of the slopes' own light and shade is kept. Low, so the sheets still read as flat paper
 * and it is the shadows thrown by the ridges that move across them. */
const SLOPE = 0.15;

/** How deep a sheet's own hairline shadow and a mountain's shadow each are, of full shadow.
 * Inside a mountain's shadow a sheet's own makes up the rest, so the stack still reads there. */
const SHEET = 0.8;
const CAST = 0.78;

/** How much of a mountain's shadow shows on the sea. */
const WATER = 0.45;

/** How far squarely lit ground is lifted towards white. */
const GLOW = 0.34;


/** Open water is transparent, so the page itself shows there. Painted, it would come back from
 * WebP or JPEG a level off the page colour, and the plate would show as a faint box. Cleared in
 * 8 px blocks (what the encoder's transform spans), keeping one painted block round everything drawn: a canvas
 * forgets the colour of clear pixels, which would otherwise smear into the edges of the land. */
function clearWater(rgba: Uint8ClampedArray, w: number, h: number, water: number) {
  const px = new Uint32Array(rgba.buffer);
  const bw = Math.ceil(w / 8);
  const bh = Math.ceil(h / 8);
  const drawn = new Uint8Array((bw + 2) * (bh + 2)); // padded by one block all round
  for (let y = 0; y < h; y++) {
    const o = ((y >> 3) + 1) * (bw + 2) + 1;
    for (let x = 0; x < w; x++) if (px[y * w + x] !== water) drawn[o + (x >> 3)] = 1;
  }
  for (let y = 0; y < bh; y++)
    for (let x = 0; x < bw; x++) {
      let near = 0;
      for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) near |= drawn[(y + j) * (bw + 2) + x + i];
      if (near) continue;
      const x1 = Math.min(w, x * 8 + 8);
      const y1 = Math.min(h, y * 8 + 8);
      for (let v = y * 8; v < y1; v++) for (let u = x * 8; u < x1; u++) rgba[(v * w + u) * 4 + 3] = 0;
    }
}

export function draw(s: Sheets, spec: CutSpec, sky: Sky | null): TerraceImage {
  const { w, h, top, cover, land } = s;
  const { light, night } = skyLight(sky);
  const k = light?.strength ?? 0;
  const shade = new Float32Array(w * h);
  const lit = new Float32Array(w * h);
  // With no sun or moon to cast them, the sheets keep a faint, short studio shadow (from the
  // north-west, as maps are drawn), so they still read as paper. It fades out as real light
  // comes up.
  if (k < 1) sweep(s, spec.step, 315, 0.95, 0.5 * (1 - k), shade, k > 0 ? null : lit);
  if (light) sweep(s, spec.step, light.azimuth, displayTan(light.altitude), k, shade, lit);
  const far = new Float32Array(w * h);
  if (k < 1) cast(s, spec.relief, spec.layers, 315, 0.95, 0.6 * (1 - k), far);
  if (light) cast(s, spec.relief, spec.layers, light.azimuth, reachTan(light.altitude), k, far);
  const broad = new Float32Array(s.from.height.length);
  if (k < 1) relief(s.from, spec.relief, 315, 0.95, 0.6 * (1 - k), broad);
  if (light) relief(s.from, spec.relief, light.azimuth, displayTan(light.altitude), k, broad);
  const broadAt = sampler(broad, s.from.hCols, s.from.hRows, s.from.factor / 2, s.place, s.scale, w, h, 1);
  const row = new Float32Array(w);
  const C = colours(spec, sky);
  const edge = 0.3 - 0.12 * night;
  const [wr, wg, wb] = C.sea;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const out = new Uint32Array(rgba.buffer);
  const water = (255 << 24) | (PAGE[2] << 16) | (PAGE[1] << 8) | PAGE[0];
  for (let i = 0, x = w, y = 0; i < out.length; i++, x++) {
    if (x >= w) {
      x = 0;
      broadAt(y++, row);
    }
    const a = land[i] / 255;
    const near = shade[i]; // the sheets' own shadows
    const c = far[i]; // the mountains'
    if (!a && near < 0.004 && c < 0.004) {
      out[i] = water >>> 0;
      continue;
    }
    // On the sea: the page under a shadow.
    const q = Math.min(1, Math.max(near * SHEET, c));
    let r = PAGE[0] + (wr - PAGE[0]) * q;
    let g = PAGE[1] + (wg - PAGE[1]) * q;
    let b = PAGE[2] + (wb - PAGE[2]) * q;
    if (a) {
      const t = top[i];
      const m = cover[i] / 255;
      let [lr, lg, lb] = C.sheets[t];
      let [dr, dg, db] = C.shade[t];
      if (m < 1) {
        const lo = C.sheets[t - 1];
        const ld = C.shade[t - 1];
        lr = lo[0] + (lr - lo[0]) * m;
        lg = lo[1] + (lg - lo[1]) * m;
        lb = lo[2] + (lb - lo[2]) * m;
        dr = ld[0] + (dr - ld[0]) * m;
        dg = ld[1] + (dg - ld[1]) * m;
        db = ld[2] + (db - ld[2]) * m;
      }
      const turn = row[x]; // the slope's own light and shade
      const e = Math.max(lit[i] * edge, turn * GLOW); // the cut edge that faces the light catches it
      lr += (255 - lr) * e;
      lg += (255 - lg) * e;
      lb += (255 - lb) * e;
      // A sheet's own shadow shows a little even inside a mountain's, so the stack still reads there.
      const big = c > -turn ? c : -turn;
      const sh = Math.max(near * SHEET, big * CAST) + near * big * (1 - CAST);
      lr += (dr - lr) * sh;
      lg += (dg - lg) * sh;
      lb += (db - lb) * sh;
      r += (lr - r) * a;
      g += (lg - g) * a;
      b += (lb - b) * a;
    }
    out[i] = ((255 << 24) | ((b + 0.5) << 16) | ((g + 0.5) << 8) | (r + 0.5)) >>> 0;
  }
  clearWater(rgba, w, h, water >>> 0);
  return { rgba, w, h, place: s.place };
}
