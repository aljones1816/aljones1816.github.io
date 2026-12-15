/**
 * Light on the land: illumination of a study's real elevation grid from a given sky position,
 * with cast shadows, posterised into hard-edged tone steps traced as vector rings.
 *
 * Pure (no DOM, no Node APIs): the build uses it for the time-neutral first paint, and a Web
 * Worker in the browser uses it for the real sun or moon over the place, right now. It only
 * reads elevation (elevation.bin, decimetres, -32768 = water); it never changes a value. Every
 * ring is an iso-line of a physically defined field, illumination = Lambert cosine with cast
 * shadow, traced with marching squares like the pipeline's contours.
 *
 * Grid units as everywhere else: x = column, y = row, cell (c, r) centred at (c + 0.5, r + 0.5).
 */

export const NODATA = -32768;

export interface ElevationGrid {
  cols: number;
  rows: number;
  /** Row-major decimetres, NODATA = water. */
  data: Int16Array;
}

export interface Surface {
  cols: number;
  rows: number;
  /** Smoothed land elevation in metres; over water, the land-weighted blur of the shore. */
  z: Float32Array;
  land: Uint8Array;
}

/** Land-only normalised Gaussian blur (σ in cells), the pipeline's smoothing, separable. */
export function surface(g: ElevationGrid, sigma: number): Surface {
  const { cols, rows, data } = g;
  const n = cols * rows;
  const land = new Uint8Array(n);
  const num = new Float32Array(n);
  const den = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (data[i] !== NODATA) {
      land[i] = 1;
      num[i] = data[i] / 10;
      den[i] = 1;
    }
  }
  if (sigma > 0) {
    const r = Math.max(1, Math.ceil(sigma * 3));
    const k = new Float32Array(2 * r + 1);
    let ks = 0;
    for (let i = -r; i <= r; i++) ks += k[i + r] = Math.exp((-i * i) / (2 * sigma * sigma));
    for (let i = 0; i < k.length; i++) k[i] /= ks;
    const pass = (src: Float32Array, horizontal: boolean) => {
      const out = new Float32Array(n);
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          let s = 0;
          for (let j = -r; j <= r; j++) {
            const xx = horizontal ? Math.min(cols - 1, Math.max(0, x + j)) : x; // "nearest" edges
            const yy = horizontal ? y : Math.min(rows - 1, Math.max(0, y + j));
            s += k[j + r] * src[yy * cols + xx];
          }
          out[y * cols + x] = s;
        }
      }
      return out;
    };
    const N = pass(pass(num, true), false);
    const D = pass(pass(den, true), false);
    for (let i = 0; i < n; i++) {
      num[i] = D[i] > 1e-6 ? N[i] / D[i] : 0;
    }
  }
  return { cols, rows, z: num, land };
}

export interface Light {
  /** Degrees clockwise from north, the direction the light comes from. */
  azimuth: number;
  /** Degrees above the horizon (90 = overhead). */
  altitude: number;
  /** Vertical exaggeration applied to the relief before lighting. */
  ve: number;
  /** Trace cast shadows (rays toward the light blocked by terrain). */
  cast?: boolean;
}

/** Lambert illumination (cosine of the incidence angle; ≤ 0 faces away) of every cell, with
 * cast shadows set just below 0. A flat cell receives sin(altitude). */
export function illumination(s: Surface, cell: number, light: Light): Float32Array {
  const { cols, rows, z } = s;
  const ve = light.ve;
  const a = (light.azimuth * Math.PI) / 180;
  const e = (Math.min(90, light.altitude) * Math.PI) / 180;
  const lx = Math.sin(a) * Math.cos(e); // east
  const ly = Math.cos(a) * Math.cos(e); // north
  const lz = Math.sin(e);
  const L = new Float32Array(cols * rows);
  for (let y = 0; y < rows; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(rows - 1, y + 1);
    for (let x = 0; x < cols; x++) {
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(cols - 1, x + 1);
      const gx = ((z[y * cols + x1] - z[y * cols + x0]) * ve) / ((x1 - x0) * cell); // dz/dx (east)
      const gy = ((z[y1 * cols + x] - z[y0 * cols + x]) * ve) / ((y1 - y0) * cell); // dz/drow (south)
      // Surface normal (east, north, up) = (−dz/de, −dz/dn, 1) with dz/dn = −gy.
      const nx = -gx;
      const ny = gy;
      L[y * cols + x] = (nx * lx + ny * ly + lz) / Math.sqrt(nx * nx + ny * ny + 1);
    }
  }
  if (light.cast !== false && light.altitude > 0 && light.altitude < 89) castShadows(s, cell, light, L);
  return L;
}

/** Horizon sweep: march across the grid away from the light, carrying the height of the
 * shadow surface (the highest sun ray grazing any terrain upwind). A cell below it is in cast
 * shadow. One pass, O(cells); the upwind value is interpolated along the cross axis. */
export function castShadows(s: Surface, cell: number, light: Light, L: Float32Array) {
  const { cols, rows, z, land } = s;
  const a = (light.azimuth * Math.PI) / 180;
  const dc = Math.sin(a); // toward the light, in columns
  const dr = -Math.cos(a); // and rows (rows run south)
  const tanAlt = Math.tan((light.altitude * Math.PI) / 180);
  const H = new Float32Array(cols * rows);
  const zz = (i: number) => (land[i] ? z[i] * light.ve : -1e9); // water never casts
  const colMajor = Math.abs(dc) >= Math.abs(dr);
  const nMain = colMajor ? cols : rows;
  const nCross = colMajor ? rows : cols;
  const stepMain = colMajor ? Math.sign(dc) : Math.sign(dr);
  const slope = colMajor ? dr / Math.abs(dc) : dc / Math.abs(dr);
  const drop = tanAlt * cell * Math.sqrt(1 + slope * slope);
  const flat = Math.sin((light.altitude * Math.PI) / 180);
  const idx = (m: number, c: number) => (colMajor ? c * cols + m : m * cols + c);
  const start = stepMain > 0 ? nMain - 1 : 0;
  for (let c = 0; c < nCross; c++) H[idx(start, c)] = zz(idx(start, c));
  for (let k = 1; k < nMain; k++) {
    const m = start - stepMain * k;
    const up = m + stepMain;
    for (let c = 0; c < nCross; c++) {
      const i = idx(m, c);
      const cc = c + slope;
      let top = -1e9;
      if (cc >= 0 && cc <= nCross - 1) {
        const c0 = Math.floor(cc);
        const c1 = Math.min(nCross - 1, c0 + 1);
        const t = cc - c0;
        top = H[idx(up, c0)] * (1 - t) + H[idx(up, c1)] * t - drop;
      }
      const h = zz(i);
      // Clearance above the grazing ray, in steps of the ray's own drop per cell: 1 on open flat
      // ground, ≤ 0 in cast shadow. Continuous across the shadow's edge, so the traced boundary
      // interpolates smoothly instead of stepping cell by cell.
      if (land[i] && top > -1e8) L[i] = Math.min(L[i], flat * ((h - top) / drop));
      H[i] = Math.max(h, top);
    }
  }
}

// ── Fields for the continuous plate (render/palette.ts) ─────────────────

/** Unit surface normals (east, north, up) of every cell under vertical exaggeration `ve`, by
 * the same central differences as illumination(). */
export interface Normals {
  nx: Float32Array;
  ny: Float32Array;
  nz: Float32Array;
}

export function normals(s: Surface, cell: number, ve: number): Normals {
  const { cols, rows, z } = s;
  const n = cols * rows;
  const nx = new Float32Array(n);
  const ny = new Float32Array(n);
  const nz = new Float32Array(n);
  for (let y = 0; y < rows; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(rows - 1, y + 1);
    for (let x = 0; x < cols; x++) {
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(cols - 1, x + 1);
      const gx = ((z[y * cols + x1] - z[y * cols + x0]) * ve) / ((x1 - x0) * cell);
      const gy = ((z[y1 * cols + x] - z[y0 * cols + x]) * ve) / ((y1 - y0) * cell);
      const m = 1 / Math.sqrt(gx * gx + gy * gy + 1);
      const i = y * cols + x;
      nx[i] = -gx * m;
      ny[i] = gy * m;
      nz[i] = m;
    }
  }
  return { nx, ny, nz };
}

/** The smoothed surface resampled k× finer (Catmull-Rom on elevation; land/water by nearest
 * cell), so light can be evaluated between the grid's cell centres. A smooth interpolant of the
 * same values: it adds resolution for the lighting, never relief (no new landforms). */
export function refine(s: Surface, k: number): Surface {
  const C = s.cols * k;
  const R = s.rows * k;
  const z = new Float32Array(C * R);
  const land = new Uint8Array(C * R);
  const at = (x: number, y: number) => s.z[Math.min(s.rows - 1, Math.max(0, y)) * s.cols + Math.min(s.cols - 1, Math.max(0, x))];
  const cr = (p0: number, p1: number, p2: number, p3: number, f: number) =>
    0.5 * (2 * p1 + (-p0 + p2) * f + (2 * p0 - 5 * p1 + 4 * p2 - p3) * f * f + (-p0 + 3 * p1 - 3 * p2 + p3) * f * f * f);
  const row = new Float32Array(4);
  for (let Y = 0; Y < R; Y++) {
    const gy = (Y + 0.5) / k - 0.5;
    const y0 = Math.floor(gy);
    const fy = gy - y0;
    const ly = Math.min(s.rows - 1, Math.max(0, Math.round(gy)));
    for (let X = 0; X < C; X++) {
      const gx = (X + 0.5) / k - 0.5;
      const x0 = Math.floor(gx);
      const fx = gx - x0;
      for (let j = 0; j < 4; j++) row[j] = cr(at(x0 - 1, y0 - 1 + j), at(x0, y0 - 1 + j), at(x0 + 1, y0 - 1 + j), at(x0 + 2, y0 - 1 + j), fx);
      z[Y * C + X] = cr(row[0], row[1], row[2], row[3], fy);
      land[Y * C + X] = s.land[ly * s.cols + Math.min(s.cols - 1, Math.max(0, Math.round(gx)))];
    }
  }
  return { cols: C, rows: R, z, land };
}

/** Lambert cosine for a light (no shadows); a flat cell receives sin(altitude). */
export function lambert(N: Normals, azimuth: number, altitude: number): Float32Array {
  const a = (azimuth * Math.PI) / 180;
  const e = (Math.min(90, altitude) * Math.PI) / 180;
  const lx = Math.sin(a) * Math.cos(e);
  const ly = Math.cos(a) * Math.cos(e);
  const lz = Math.sin(e);
  const out = new Float32Array(N.nz.length);
  for (let i = 0; i < out.length; i++) out[i] = N.nx[i] * lx + N.ny[i] * ly + N.nz[i] * lz;
  return out;
}

// ── Tracing ───────────────────────────────────────────────────────────────

export interface TraceOptions {
  /** Douglas–Peucker tolerance (grid units). */
  tol?: number;
  /** Rings smaller than this (cells²) are dropped. */
  minArea?: number;
}

type Pt = [number, number];

/** Closed rings bounding the land where `field` < v (or > v with `above`), closed along the
 * grid edge, as SVG path data (even-odd fill). Water is never inside. */
export function trace(field: Float32Array, s: Surface, v: number, above = false, o: TraceOptions = {}): string {
  const { cols, rows, land } = s;
  const W = cols + 2;
  const PAD = Number.NaN;
  // Inside test and value on the padded lattice (I, J) = (col + 1, row + 1).
  const val = (I: number, J: number): number => {
    const x = I - 1;
    const y = J - 1;
    if (x < 0 || y < 0 || x >= cols || y >= rows) return PAD;
    const i = y * cols + x;
    if (!land[i]) return above ? -9 : 9;
    return field[i];
  };
  const isIn = (g: number) => (g === g ? (above ? g > v : g < v) : false);
  const nKeys = W * (rows + 2) * 2;
  const adjA = new Int32Array(nKeys).fill(-1);
  const adjB = new Int32Array(nKeys).fill(-1);
  const px = new Float32Array(nKeys);
  const py = new Float32Array(nKeys);
  const hKey = (I: number, J: number) => (J * W + I) * 2;
  const vKey = (I: number, J: number) => (J * W + I) * 2 + 1;
  const cross = (g1: number, g2: number) => {
    if (g1 !== g1 || g2 !== g2) return 0.5; // grid edge: close the ring on the boundary
    const t = (v - g1) / (g2 - g1);
    return t < 0 ? 0 : t > 1 ? 1 : t;
  };
  const point = (key: number, I: number, J: number, horizontal: boolean, g1: number, g2: number) => {
    const t = cross(g1, g2);
    let x = I - 0.5 + (horizontal ? t : 0);
    let y = J - 0.5 + (horizontal ? 0 : t);
    px[key] = Math.min(cols, Math.max(0, x));
    py[key] = Math.min(rows, Math.max(0, y));
  };
  const link = (k1: number, k2: number) => {
    if (adjA[k1] < 0) adjA[k1] = k2;
    else adjB[k1] = k2;
    if (adjA[k2] < 0) adjA[k2] = k1;
    else adjB[k2] = k1;
  };

  for (let J = 0; J <= rows; J++) {
    for (let I = 0; I <= cols; I++) {
      const ga = val(I, J), gb = val(I + 1, J), gc = val(I + 1, J + 1), gd = val(I, J + 1);
      const ia = isIn(ga), ib = isIn(gb), ic = isIn(gc), id = isIn(gd);
      const code = (ia ? 1 : 0) | (ib ? 2 : 0) | (ic ? 4 : 0) | (id ? 8 : 0);
      if (code === 0 || code === 15) continue;
      const T = hKey(I, J), R = vKey(I + 1, J), B = hKey(I, J + 1), Lk = vKey(I, J);
      if (ia !== ib) point(T, I, J, true, ga, gb);
      if (ib !== ic) point(R, I + 1, J, false, gb, gc);
      if (id !== ic) point(B, I, J + 1, true, gd, gc);
      if (ia !== id) point(Lk, I, J, false, ga, gd);
      switch (code) {
        case 1: case 14: link(Lk, T); break;
        case 2: case 13: link(T, R); break;
        case 3: case 12: link(Lk, R); break;
        case 4: case 11: link(R, B); break;
        case 6: case 9: link(T, B); break;
        case 7: case 8: link(Lk, B); break;
        case 5: case 10: {
          const centre = (ga + gb + gc + gd) / 4;
          const cIn = isIn(centre);
          // a & c inside (5): a connected centre joins them, cutting off b and d.
          if ((code === 5) === cIn) {
            link(T, R);
            link(B, Lk);
          } else {
            link(Lk, T);
            link(R, B);
          }
          break;
        }
      }
    }
  }

  const tol = o.tol ?? 0.45;
  const minArea = o.minArea ?? 6;
  let out = "";
  for (let k0 = 0; k0 < nKeys; k0++) {
    if (adjA[k0] < 0) continue;
    const ring: Pt[] = [];
    let prev = -1;
    let k = k0;
    while (k >= 0) {
      ring.push([px[k], py[k]]);
      const next = adjA[k] !== prev ? adjA[k] : adjB[k];
      adjA[k] = adjB[k] = -1; // visited
      prev = k;
      k = next;
      if (k === k0 || (k >= 0 && adjA[k] < 0)) break;
    }
    if (ring.length < 4 || Math.abs(area(ring)) < minArea) continue;
    const simple = simplifyRing(ring, tol);
    if (simple.length >= 3) out += pathOf(simple);
  }
  return out;
}

function area(p: Pt[]): number {
  let s = 0;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) s += p[j][0] * p[i][1] - p[i][0] * p[j][1];
  return s / 2;
}

/** Douglas–Peucker on a closed ring (split at the point farthest from the first). */
function simplifyRing(p: Pt[], tol: number): Pt[] {
  if (tol <= 0 || p.length < 5) return p;
  let far = 0;
  let best = -1;
  for (let i = 1; i < p.length; i++) {
    const d = (p[i][0] - p[0][0]) ** 2 + (p[i][1] - p[0][1]) ** 2;
    if (d > best) ((best = d), (far = i));
  }
  const a = dp([...p.slice(0, far + 1)], tol);
  const b = dp([...p.slice(far), p[0]], tol);
  return [...a.slice(0, -1), ...b.slice(0, -1)];
}

function dp(p: Pt[], tol: number): Pt[] {
  const keep = new Uint8Array(p.length);
  keep[0] = keep[p.length - 1] = 1;
  const stack: [number, number][] = [[0, p.length - 1]];
  const t2 = tol * tol;
  while (stack.length) {
    const [s, e] = stack.pop()!;
    const [ax, ay] = p[s];
    const dx = p[e][0] - ax;
    const dy = p[e][1] - ay;
    const len2 = dx * dx + dy * dy;
    let idx = -1;
    let md = t2;
    for (let i = s + 1; i < e; i++) {
      let d: number;
      if (len2 === 0) d = (p[i][0] - ax) ** 2 + (p[i][1] - ay) ** 2;
      else {
        const c = (p[i][0] - ax) * dy - (p[i][1] - ay) * dx;
        d = (c * c) / len2;
      }
      if (d > md) ((md = d), (idx = i));
    }
    if (idx >= 0) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  return p.filter((_, i) => keep[i]);
}

const f1 = (v: number) => {
  const s = (Math.round(v * 10) / 10).toFixed(1);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
};

function pathOf(p: Pt[]): string {
  let s = `M${f1(p[0][0])} ${f1(p[0][1])}L`;
  let last = "";
  for (let i = 1; i < p.length; i++) {
    const q = `${f1(p[i][0])} ${f1(p[i][1])}`;
    if (q === last) continue;
    s += (i > 1 ? " " : "") + q;
    last = q;
  }
  return s + "Z";
}

// ── Tone plates ───────────────────────────────────────────────────────────

/** One posterised tone: the land darker than k × flat illumination (k ≤ 0: in shadow, cast or
 * self) or, with `above`, brighter than it (lit faces under the moon). */
export interface ToneStep {
  k: number;
  above?: boolean;
}

/** Trace a set of tone steps for one light. Returns path data per step, in order. */
export function tones(s: Surface, cell: number, light: Light, steps: ToneStep[], o: TraceOptions = {}): string[] {
  const L = illumination(s, cell, light);
  const flat = Math.sin((Math.min(90, light.altitude) * Math.PI) / 180);
  return steps.map((st) => trace(L, s, st.k <= 0 && !st.above ? 0 : st.k * flat, !!st.above, o));
}
