/**
 * Terraced relief, stage 4: the stepped solid seen by the fixed oblique camera, as RGBA.
 *
 * Geometry: six flat shelves (tier × spec.step, grid units) cut along contours of the smoothed
 * field, joined by vertical walls. Orthographic camera, `tilt` from overhead (default 25°):
 * screen Y = yc + (y − yc)·cos t − z·sin t, X = x. Nothing slopes: a shelf top is one flat
 * pigment (darkened toward the palette ink only by cast shadow, ≤ CAST_MAX) plus a fine grain
 * fixed to artwork coordinates; a wall is the pigment of its plate toward the ink by
 * clamp(0.38 − 0.11·facing + 0.17·cast, 0.17, 0.65), with a thin darker lip at its top edge
 * (reference: 0.36). Water and everything outside the land is page paper.
 *
 * Method: every output column is split into SUBCOLS sub-columns; each walks the ground front to
 * back one cell row at a time. Between two cell centres the bilinear field is linear along the
 * column, so each contour (and the coast) crossing is found in closed form — tiers come from the
 * smoothed field at full precision, never from a coarse tier raster. Shelf tops and walls become
 * screen spans with fractional ends, clipped against a running horizon (nearer surfaces occlude
 * farther ones), and accumulated as exact vertical coverage: cut edges and silhouettes are
 * antialiased at any device scale, with no raster stepping. Wall orientation comes from the
 * smoothed field's interpolated gradient, so there are no per-column strip seams. Cast shadow is
 * read from castShadow's grid using only samples on the same shelf, so it stops at the cut.
 *
 * Per-Field preparation (sampler, gradients, the shadow grid's tiers) is cached against the
 * Field object, so a lighting change re-renders without rebuilding geometry. Fields are treated
 * as immutable.
 */
import { LAND_AT, Sampler, boundaryMetres, tierGrid } from "./quantize.ts";
import { CAST_MAX, TIERS, TILT_DEG, WATER, type Field, type RenderOptions, type RGB, type TerraceImage, type TerraceSpec } from "./types.ts";

/** Wall darkness toward the ink: clamp(base − facing·f + cast·c, min, max). */
export const WALL = { base: 0.38, facing: 0.11, cast: 0.17, min: 0.17, max: 0.65 } as const;
/** The lip: a thin band at the top of each riser, blended toward the ink by `blend`; thickness
 * as a fraction of the projected riser (reference ≈ 1.5–2 px of a 30 px riser at 1050 px). */
export const LIP = { blend: 0.36, over: 0.08, ofRiser: 0.06 } as const;
/** Print grain: ± amplitude (0–255 units, reference ±2.5) on a lattice of `perUnit` cells per
 * grid unit in artwork coordinates — fixed to the plate, never to pixels or time. Land only. */
export const GRAIN = { amp: 2.5, perUnit: 3 } as const;
/** Horizontal sub-columns per output pixel (vertical coverage is exact). */
const SUBCOLS = 3;
/** Output columns resolved together (cache-friendly writes). */
const BLOCK = 16;

function hash(x: number, y: number): number {
  let n = Math.imul(x + 721, 374761393) + Math.imul(y + 183, 668265263);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

const mixc = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

interface Prepared {
  S: Sampler;
  gxE: Float32Array;
  gyE: Float32Array;
  gxL: Float32Array;
  gyL: Float32Array;
  tiers: Map<string, Uint8Array>;
  quads: Map<string, Uint8Array>;
}
const prepared = new WeakMap<Field, Prepared>();

function prepare(f: Field): Prepared {
  let p = prepared.get(f);
  if (p) return p;
  const { cols, rows } = f;
  const S = new Sampler(f);
  const { hl, l: land, lm: soft } = S;
  // Wall orientation: central-difference gradients of the smoothed elevation (water neighbours
  // replaced by the cell itself) and of the softened land mask (for coastal cliffs), per cell.
  const n = cols * rows;
  const gxE = new Float32Array(n), gyE = new Float32Array(n), gxL = new Float32Array(n), gyL = new Float32Array(n);
  for (let y = 0; y < rows; y++) {
    const y0 = Math.max(0, y - 1), y1 = Math.min(rows - 1, y + 1);
    for (let x = 0; x < cols; x++) {
      const x0 = Math.max(0, x - 1), x1 = Math.min(cols - 1, x + 1);
      const i = y * cols + x;
      gxL[i] = (soft[y * cols + x1] - soft[y * cols + x0]) / Math.max(1, x1 - x0);
      gyL[i] = (soft[y1 * cols + x] - soft[y0 * cols + x]) / Math.max(1, y1 - y0);
      if (!land[i]) continue;
      const c = hl[i];
      const ia = y * cols + x0, ib = y * cols + x1, ic = y0 * cols + x, id = y1 * cols + x;
      gxE[i] = ((land[ib] ? hl[ib] : c) - (land[ia] ? hl[ia] : c)) / Math.max(1, x1 - x0);
      gyE[i] = ((land[id] ? hl[id] : c) - (land[ic] ? hl[ic] : c)) / Math.max(1, y1 - y0);
    }
  }
  p = { S, gxE, gyE, gxL, gyL, tiers: new Map(), quads: new Map() };
  prepared.set(f, p);
  return p;
}

const specKey = (s: TerraceSpec) => `${s.lo}|${s.hi}|${s.gamma}|${s.thresholds.join(",")}`;

/** Per quad of cell centres (r, x)…(r + 1, x + 1): the tier if every point inside is on that
 * one shelf (all four soft-mask corners land and all land corners on the same tier — the
 * elevation inside is a weighted mean of the land corners), WATER if every point is water,
 * MIXED otherwise. Lets the column walk skip the quads no contour or coast passes through. */
const MIXED = 254;
function quadCodes(p: Prepared, f: Field, spec: TerraceSpec): Uint8Array {
  const key = specKey(spec);
  let q = p.quads.get(key);
  if (q) return q;
  const { cols, rows } = f;
  const { hl, l, lm } = p.S;
  const bnd = boundaryMetres(spec);
  const ct = new Uint8Array(cols * rows);
  for (let i = 0; i < ct.length; i++) {
    if (!l[i]) {
      ct[i] = WATER;
      continue;
    }
    let t = 0;
    while (t < TIERS - 1 && hl[i] >= bnd[t]) t++;
    ct[i] = t;
  }
  q = new Uint8Array(cols * rows).fill(MIXED);
  for (let r = 0; r + 1 < rows; r++) {
    for (let x = 0; x + 1 < cols; x++) {
      const a = r * cols + x, b = a + 1, c = a + cols, d = c + 1;
      const nl = (lm[a] >= LAND_AT ? 1 : 0) + (lm[b] >= LAND_AT ? 1 : 0) + (lm[c] >= LAND_AT ? 1 : 0) + (lm[d] >= LAND_AT ? 1 : 0);
      if (nl === 0) {
        q[a] = WATER;
        continue;
      }
      if (nl < 4) continue;
      let t = -1;
      let ok = true;
      for (const i of [a, b, c, d]) {
        if (ct[i] === WATER) continue;
        if (t < 0) t = ct[i];
        else if (ct[i] !== t) ok = false;
      }
      if (ok && t >= 0) q[a] = t;
    }
  }
  p.quads.set(key, q);
  return q;
}

function shadowTiers(p: Prepared, f: Field, spec: TerraceSpec, sub: number): Uint8Array {
  const key = `${sub}|${specKey(spec)}`;
  let t = p.tiers.get(key);
  if (!t) {
    t = tierGrid(f, spec, sub).tiers;
    p.tiers.set(key, t);
  }
  return t;
}

export function renderTerraces(f: Field, spec: TerraceSpec, o: RenderOptions): TerraceImage {
  const { cols, rows } = f;
  const scale = o.scale;
  const view = o.view;
  const yc = o.yc;
  const step = spec.step;
  const tilt = ((o.tilt ?? TILT_DEG) * Math.PI) / 180;
  const ct = Math.cos(tilt);
  const st = Math.abs(Math.sin(tilt)) < 1e-12 ? 0 : Math.sin(tilt);

  // ── Placement: the whole view, with headroom for the highest shelf at the back edge. The back
  // and front edges are cuts of the view, not silhouettes: the back edge of the ground sits on a
  // pixel boundary, and the image stops at the last whole pixel row (≤ 1 px short of the front).
  const zTop = (TIERS - 1) * step;
  const backY = yc + (view.y - yc) * ct;
  const frontY = yc + (view.y + view.h - yc) * ct;
  const lift = Math.ceil(zTop * st * scale - 1e-9);
  const placeY = backY - lift / scale;
  const w = Math.max(1, Math.round(view.w * scale));
  const h = Math.max(1, Math.floor((frontY - placeY) * scale + 1e-6));
  const place = { x: view.x, y: placeY, w: w / scale, h: h / scale };
  const rgba = new Uint8ClampedArray(w * h * 4);
  // Packed writes; byte order checked once (every browser and Node target is little-endian).
  const out32 = new Uint32Array(rgba.buffer);
  const le = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
  const pack = (r: number, g: number, b: number) => {
    const R = r <= 0 ? 0 : r >= 255 ? 255 : (r + 0.5) | 0;
    const G = g <= 0 ? 0 : g >= 255 ? 255 : (g + 0.5) | 0;
    const B = b <= 0 ? 0 : b >= 255 ? 255 : (b + 0.5) | 0;
    return le ? ((255 << 24) | (B << 16) | (G << 8) | R) >>> 0 : ((R << 24) | (G << 16) | (B << 8) | 255) >>> 0;
  };

  // Pixel row of ground (y, z): A + y·kY − z·kZ.
  const kY = ct * scale;
  const kZ = st * scale;
  const A = (yc - yc * ct - placeY) * scale;
  const py = (y: number, t: number) => A + y * kY - t * step * kZ;

  // ── Grade.
  const g = o.grade;
  const ink = g.ink;
  const paper = g.paper;
  // The grade arrives finished (palettes.ts gradeFor applies the provisional night darkening);
  // the renderer never re-grades it.
  const pig: RGB[] = g.pigments.slice(0, TIERS);

  // ── Field access (cached per Field).
  const P = prepare(f);
  const { hl, l: land, lm: soft } = P.S;
  const { gxE, gyE, gxL, gyL } = P;
  const bnd = boundaryMetres(spec);
  const tierAt = (m: number) => {
    let t = 0;
    while (t < TIERS - 1 && m >= bnd[t]) t++;
    return t;
  };
  const bil = (a: Float32Array, x: number, y: number) => {
    let gx = x - 0.5, gy = y - 0.5;
    gx = gx < 0 ? 0 : gx > cols - 1 ? cols - 1 : gx;
    gy = gy < 0 ? 0 : gy > rows - 1 ? rows - 1 : gy;
    const x0 = Math.min(Math.floor(gx), Math.max(0, cols - 2)), y0 = Math.min(Math.floor(gy), Math.max(0, rows - 2));
    const x1 = Math.min(cols - 1, x0 + 1), y1 = Math.min(rows - 1, y0 + 1);
    const fx = gx - x0, fy = gy - y0;
    return (a[y0 * cols + x0] * (1 - fx) + a[y0 * cols + x1] * fx) * (1 - fy) + (a[y1 * cols + x0] * (1 - fx) + a[y1 * cols + x1] * fx) * fy;
  };

  // ── Light (wall facing).
  const light = o.light;
  let lx = 0, ly = 0, lstr = 0;
  if (light && light.strength > 0) {
    const az = (light.azimuth * Math.PI) / 180;
    lx = Math.sin(az);
    ly = -Math.cos(az);
    lstr = Math.min(1, light.strength);
  }

  // ── Cast shadow, read per shelf (only samples of the same tier), bilinear within a shelf.
  const sh = o.shadow;
  const ssub = sh ? sh.sub : 1;
  const sd = sh ? sh.data : null;
  const sW = cols * ssub, sH = rows * ssub;
  const sT = sh ? shadowTiers(P, f, spec, ssub) : null;
  // Column part of the lookup, set per x by shadowCol.
  let sx0 = 0, sx1 = 0, sfx = 0;
  const shadowCol = (x: number) => {
    let gx = x * ssub - 0.5;
    gx = gx < 0 ? 0 : gx > sW - 1 ? sW - 1 : gx;
    sx0 = Math.floor(gx);
    sx1 = sx0 + 1 < sW ? sx0 + 1 : sx0;
    sfx = gx - sx0;
  };
  const shadowAt = (y: number, t: number): number => {
    if (!sd || !sT) return 0;
    let gy = y * ssub - 0.5;
    gy = gy < 0 ? 0 : gy > sH - 1 ? sH - 1 : gy;
    const y0 = Math.floor(gy);
    const y1 = y0 + 1 < sH ? y0 + 1 : y0;
    const fy = gy - y0;
    const i00 = y0 * sW + sx0, i10 = y0 * sW + sx1, i01 = y1 * sW + sx0, i11 = y1 * sW + sx1;
    const w00 = (1 - sfx) * (1 - fy), w10 = sfx * (1 - fy), w01 = (1 - sfx) * fy, w11 = sfx * fy;
    let acc = 0, ws = 0;
    if (sT[i00] === t) ((acc += w00 * sd[i00]), (ws += w00));
    if (sT[i10] === t) ((acc += w10 * sd[i10]), (ws += w10));
    if (sT[i01] === t) ((acc += w01 * sd[i01]), (ws += w01));
    if (sT[i11] === t) ((acc += w11 * sd[i11]), (ws += w11));
    if (ws > 1e-6) return acc / ws;
    return w00 * sd[i00] + w10 * sd[i10] + w01 * sd[i01] + w11 * sd[i11];
  };

  // ── Accumulation for a block of BLOCK output columns: wall colour + coverage, and shelf-top
  // coverage per tier (its colour, which depends only on row, column and tier, is applied once
  // per pixel when the block is resolved).
  const NB = h * BLOCK;
  const accR = new Float32Array(NB), accG = new Float32Array(NB), accB = new Float32Array(NB), accC = new Float32Array(NB);
  const covT = new Float32Array(NB * TIERS);
  const tmask = new Uint8Array(NB); // which tiers have top coverage in each pixel
  const quad = quadCodes(P, f, spec);
  // The current sub-column: cells x0 and x1 = x0 + 1 (clamped), weight fx toward x1.
  let cX0 = 0, cX1 = 0, cFx = 0;
  // HL (elevation × land), L (land), M (soft mask) at cell row r of the current sub-column.
  let vH = 0, vL = 0, vM = 0;
  const rowVals = (r: number) => {
    const i0 = r * cols + cX0, i1 = r * cols + cX1;
    vH = hl[i0] + (hl[i1] - hl[i0]) * cFx;
    vL = land[i0] + (land[i1] - land[i0]) * cFx;
    vM = soft[i0] + (soft[i1] - soft[i0]) * cFx;
  };
  const wt = 1 / SUBCOLS;
  let hor = h; // running horizon (pixel row): everything below it is already covered
  let cx = 0; // ground x of the current sub-column
  let lx0 = 0; // column within the block
  const lipPx = LIP.ofRiser * step * kZ;

  const spanFlat = (a: number, b: number, c: RGB) => {
    if (a >= hor) return;
    if (b > hor) b = hor;
    hor = a;
    if (b <= a) return;
    const r0 = a > 0 ? Math.floor(a) : 0, r1 = b < h ? Math.ceil(b) : h;
    for (let r = r0; r < r1; r++) {
      const lo = a > r ? a : r, hi = b < r + 1 ? b : r + 1;
      const cov = (hi - lo) * wt;
      if (cov <= 0) continue;
      const k = r * BLOCK + lx0;
      accR[k] += c[0] * cov;
      accG[k] += c[1] * cov;
      accB[k] += c[2] * cov;
      accC[k] += cov;
    }
  };
  const spanTop = (a: number, b: number, t: number) => {
    if (a >= hor) return;
    if (b > hor) b = hor;
    hor = a;
    if (b <= a) return;
    const r0 = a > 0 ? Math.floor(a) : 0, r1 = b < h ? Math.ceil(b) : h;
    for (let r = r0; r < r1; r++) {
      const lo = a > r ? a : r, hi = b < r + 1 ? b : r + 1;
      const cov = (hi - lo) * wt;
      if (cov <= 0) continue;
      const k = r * BLOCK + lx0;
      covT[k * TIERS + t] += cov;
      tmask[k] |= 1 << t;
      accC[k] += cov;
    }
  };
  const wallCol: RGB = [0, 0, 0];
  const lipC: RGB = [0, 0, 0];
  /** The riser from level l − 1 up to l at ground row y; tUp = the shelf directly behind it. */
  const wall = (l: number, y: number, tUp: number, coastal: boolean) => {
    const a = A + y * kY - l * step * kZ;
    const b = a + step * kZ;
    if (b - a <= 1e-6 || a >= hor) return;
    let facing = 0;
    if (lstr > 0) {
      const gx = coastal ? bil(gxL, cx, y) : bil(gxE, cx, y);
      const gy = coastal ? bil(gyL, cx, y) : bil(gyE, cx, y);
      const m = Math.hypot(gx, gy);
      if (m > 1e-9) facing = (-(gx * lx + gy * ly) / m) * lstr; // outward = downhill = −∇
    }
    let cast = 0;
    if (sd) {
      shadowCol(cx);
      cast = shadowAt(y - 0.5 / ssub, tUp);
    }
    let d = WALL.base - WALL.facing * facing + WALL.cast * cast;
    d = d < WALL.min ? WALL.min : d > WALL.max ? WALL.max : d;
    // Stacked plates: the face between levels l − 1 and l is the cut edge of plate l, in plate
    // l's pigment, with its own lip — as in the approved reference (pal[l] per level).
    const p = pig[l];
    wallCol[0] = p[0] + (ink[0] - p[0]) * d;
    wallCol[1] = p[1] + (ink[1] - p[1]) * d;
    wallCol[2] = p[2] + (ink[2] - p[2]) * d;
    const lip = Math.min(lipPx, b - a);
    spanFlat(a + lip, b, wallCol); // nearer (lower on screen) first
    // The lip is the darkest line of the cut: never lighter than the wall below it or a shadowed
    // shelf above it (a fixed lip read as a lit contour line across cast shadows).
    const dl = d + LIP.over > LIP.blend ? d + LIP.over : LIP.blend;
    lipC[0] = p[0] + (ink[0] - p[0]) * dl;
    lipC[1] = p[1] + (ink[1] - p[1]) * dl;
    lipC[2] = p[2] + (ink[2] - p[2]) * dl;
    spanFlat(a, a + lip, lipC);
  };

  // Segment state for the column walk (see below).
  let runFront = 0, yA = 0, q0 = 0, q1 = 1, H0 = 0, L0 = 0, dH = 0, dL = 0;
  /** Ground y where level l is crossed in the current segment (HL − b·L = 0), clamped to it. */
  const levelY = (l: number) => {
    const bb = bnd[l - 1];
    let q = (bb * L0 - H0) / (dH - bb * dL);
    q = q > q0 ? (q < q1 ? q : q1) : q0;
    return yA - q;
  };
  /** Shelf-to-shelf steps from tier `from` to tier `to` (both land) within the segment. */
  const steps = (from: number, to: number) => {
    if (to > from) {
      for (let l = from + 1; l <= to; l++) {
        const y = levelY(l);
        spanTop(py(y, l - 1), py(runFront, l - 1), l - 1);
        runFront = y;
        wall(l, y, l, false);
      }
    } else {
      for (let l = from; l > to; l--) {
        const y = levelY(l);
        spanTop(py(y, l), py(runFront, l), l);
        runFront = y;
      }
    }
  };
  /** The field at ground row y of the current sub-column's profile: tier, or WATER. */
  const tierAtY = (y: number): number => {
    if (y < 0 || y > rows) return WATER;
    let gy = y - 0.5;
    gy = gy < 0 ? 0 : gy > rows - 1 ? rows - 1 : gy;
    const r0 = Math.min(Math.floor(gy), Math.max(0, rows - 2));
    const r1 = r0 + 1 < rows ? r0 + 1 : r0;
    const fy = gy - r0;
    rowVals(r1);
    const H1 = vH, L1 = vL, M1 = vM;
    rowVals(r0);
    if (vM + (M1 - vM) * fy < LAND_AT) return WATER;
    const wl = vL + (L1 - vL) * fy;
    if (wl < 1e-6) return WATER;
    return tierAt((vH + (H1 - vH) * fy) / wl);
  };

  const yHi = Math.min(view.y + view.h, rows); // the walked ground range (outside the grid: water)
  const yLo = Math.max(view.y, 0);
  const grainRow = new Int32Array(h);
  for (let r = 0; r < h; r++) grainRow[r] = Math.floor((placeY + (r + 0.5) / scale) * GRAIN.perUnit);

  const paperPx = pack(paper[0], paper[1], paper[2]);
  for (let px0 = 0; px0 < w; px0 += BLOCK) {
    const bw = Math.min(BLOCK, w - px0);
    accR.fill(0);
    accG.fill(0);
    accB.fill(0);
    accC.fill(0);
    for (lx0 = 0; lx0 < bw; lx0++) {
      const px = px0 + lx0;
      for (let sc = 0; sc < SUBCOLS; sc++) {
        const x = view.x + (px + (sc + 0.5) / SUBCOLS) / scale;
        if (x < 0 || x > cols || yHi <= yLo) continue;
        cx = x;
        // Column profile: the field interpolated to this x, per cell row.
        let gx = x - 0.5;
        gx = gx < 0 ? 0 : gx > cols - 1 ? cols - 1 : gx;
        cX0 = Math.min(Math.floor(gx), Math.max(0, cols - 2));
        cX1 = Math.min(cols - 1, cX0 + 1);
        cFx = gx - cX0;
        const quadCol = cX1 > cX0 ? cX0 : -1; // no quads in a one-column grid
        // Walk front to back, one cell-row segment at a time. Between two cell centres HL
        // (elevation × land), L (land) and M (soft mask) are linear, so the elevation HL/L is
        // monotone and every contour / coast crossing has a closed form: exact sub-pixel edges.
        hor = h;
        let cur = tierAtY(yHi);
        runFront = yHi;
        for (let r = rows - 2; r >= 0; r--) {
          yA = r + 1.5; // front end (q = 0): cell row r + 1; back end (q = 1): row r
          if (yA - 1 >= yHi) continue;
          if (yA <= yLo) break;
          if (quadCol >= 0 && quad[r * cols + quadCol] === cur) continue; // nothing crosses it
          q0 = yA > yHi ? yA - yHi : 0;
          q1 = yA - 1 < yLo ? yA - yLo : 1;
          rowVals(r + 1);
          H0 = vH;
          L0 = vL;
          const M0 = vM;
          rowVals(r);
          dH = vH - H0;
          dL = vL - L0;
          const dM = vM - M0;
          // State at the back end of the clipped segment; nothing can change in between if it
          // equals the front state (M linear, HL/L monotone).
          const Lq = L0 + dL * q1;
          const t1 = M0 + dM * q1 >= LAND_AT && Lq >= 1e-6 ? tierAt((H0 + dH * q1) / Lq) : WATER;
          if (t1 === cur) continue;
          if (cur !== WATER && t1 !== WATER) steps(cur, t1);
          else {
            // The coast: where the soft mask crosses ½.
            let qm = (LAND_AT - M0) / dM;
            qm = qm > q0 ? (qm < q1 ? qm : q1) : q0;
            const ym = yA - qm;
            const Lm = L0 + dL * qm;
            const tm = Lm >= 1e-6 ? tierAt((H0 + dH * qm) / Lm) : t1 !== WATER ? t1 : cur;
            if (cur !== WATER) {
              // land → water: any steps before the shore, then the shelf ends at it.
              if (tm !== cur) steps(cur, tm);
              spanTop(py(ym, tm), py(runFront, tm), tm);
              runFront = ym;
            } else {
              // water → land: a cliff from the water up to the first shelf, then any steps.
              runFront = ym;
              for (let l = 1; l <= tm; l++) wall(l, ym, tm, true);
              if (t1 !== tm) steps(tm, t1);
            }
          }
          cur = t1;
        }
        if (cur !== WATER) spanTop(py(yLo, cur), py(runFront, cur), cur);
      }
    }

    // Resolve the block: shelf tops (pigment × cast shadow) + walls over paper, grain on land.
    for (let lx = 0; lx < bw; lx++) {
      const px = px0 + lx;
      const X = place.x + (px + 0.5) / scale;
      const ix = Math.floor(X * GRAIN.perUnit);
      if (sd) shadowCol(X);
      for (let r = 0; r < h; r++) {
        const k = r * BLOCK + lx;
        let c = accC[k];
        const o = r * w + px;
        if (c <= 1e-6) {
          out32[o] = paperPx;
          if (tmask[k]) {
            covT.fill(0, k * TIERS, k * TIERS + TIERS);
            tmask[k] = 0;
          }
          continue;
        }
        let R = accR[k], G = accG[k], B = accB[k];
        const kt = k * TIERS;
        const mask = tmask[k];
        tmask[k] = 0;
        for (let t = 0; mask >> t; t++) {
          if (!((mask >> t) & 1)) continue;
          const cov = covT[kt + t];
          covT[kt + t] = 0;
          const p = pig[t];
          let s = 0;
          if (sd && kY > 0) s = shadowAt((r + 0.5 - A + t * step * kZ) / kY, t) * CAST_MAX;
          R += (p[0] + (ink[0] - p[0]) * s) * cov;
          G += (p[1] + (ink[1] - p[1]) * s) * cov;
          B += (p[2] + (ink[2] - p[2]) * s) * cov;
        }
        if (c > 1) {
          R /= c;
          G /= c;
          B /= c;
          c = 1;
        }
        const gr = (hash(ix, grainRow[r]) - 0.5) * 2 * GRAIN.amp * c;
        const rest = 1 - c;
        out32[o] = pack(R + rest * paper[0] + gr, G + rest * paper[1] + gr, B + rest * paper[2] + gr);
      }
    }
  }
  return { rgba, w, h, place };
}
