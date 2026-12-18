/**
 * Living Terrain renderer: published study data + a treatment → SVG markup.
 *
 * Pure (no DOM, no Node APIs), so the very same code writes the build-time static.svg and draws
 * the live plate in the browser. Geometry is only ever selected, clipped and grouped here, never
 * moved, save one exception: the coast (water and shoreline) is smoothed by corner cutting, so
 * the cell-sized facets of the trace read as a coastline (SPEC §6.4 permits selective
 * smoothing). Every line is a contour or shoreline traced by the pipeline from real elevation data,
 * every tone a ring traced by ./shade.ts from the same elevation lit by a real sky. The art
 * direction lives in which of them are printed, in what tone, weight and opacity.
 */
import { INK, LICHEN, NIGHT, PAPER, PRESET, type Treatment } from "./treatments.ts";
import type { Inks } from "./palette.ts";

export interface ContoursV2 {
  version?: number;
  cols: number;
  rows: number;
  interval: number;
  indexInterval: number;
  slopeBreaks?: number[];
  levels: { elev: number; index: boolean; runs?: string[]; d?: string }[];
  water?: { d: string };
  shoreline?: { d: string };
}

export interface RenderStudy {
  id: string;
  cols: number;
  rows: number;
  interval: number;
  indexInterval: number;
  /** Viewport (grid units) the SVG's viewBox shows. */
  view: { x: number; y: number; w: number; h: number };
  rot: number;
  /** Projected-grid lines for Explore (UTM metres): origin, cell size and spacing. */
  originX: number;
  originY: number;
  cell: number;
  gridSpacing: number;
}

export interface RenderOptions {
  /** Static artwork: clip geometry to the viewBox (plus a margin) and embed the small-plate
   * rule; live drawing keeps the whole grid so the plate can drift and be explored. */
  clip?: boolean;
  /** Include the survey grid (hidden until Explore; styled by the component). */
  grid?: boolean;
  /** Include the hairline contours (class lt-sec: Explore only; styled by the component). */
  secondaries?: boolean;
  /** Include the inked contours too (the study's chosen levels and their intermediates, class
   * lt-pri). At rest the plate is tone alone; every contour belongs to Explore, so only the live
   * plate (which can be explored) draws them, and the component hides them until then. */
  primaries?: boolean;
  /** Traced tone plates (render/shade.ts via render/plate.ts), printed in order. */
  shade?: ShadeLayer[];
  /** 0 = day plate … 1 = night plate: the palette crossfades through civil twilight. */
  night?: number;
  /** Continuous plate (render/palette.ts): the lit image, placed in grid units, under the
   * vector water and contours… */
  raster?: { href: string; x: number; y: number; w: number; h: number };
  /** …and the colours of the vector layer for this sky. With inks, contours print in two levels
   * (with `primaries`): the study's chosen levels and one intermediate real contour between
   * adjacent primaries (dropped where it would crowd on screen). */
  inks?: Inks;
  /** The plate's tone position (0–1) at grid coordinates: contours crossing deep shade take
   * the pale ink (Inks.lineOnDark), so they keep their contrast against what they cross. */
  toneAt?: (x: number, y: number) => number;
  /** Terraced relief (./terraced/): `raster` is the oblique image (class lt-oblique), placed by
   * the rasteriser in grid units; no vector water or shoreline (the image draws water as paper
   * and the plate has no outlines). `plan`, when given, is the same plate seen from overhead
   * (class lt-plan), shown only in Explore under its grid and contours. */
  terraced?: { plan?: { href: string; x: number; y: number; w: number; h: number } };
}

export interface ShadeLayer {
  d: string;
  fill: string;
  opacity: number;
}

/** Mix two #rrggbb colours (t = 0 → a, 1 → b). */
export function mix(a: string, b: string, t: number): string {
  if (t <= 0) return a;
  if (t >= 1) return b;
  const pa = parseInt(a.slice(1), 16);
  const pb = parseInt(b.slice(1), 16);
  let out = "#";
  for (const sh of [16, 8, 0]) {
    const v = Math.round(((pa >> sh) & 255) * (1 - t) + ((pb >> sh) & 255) * t);
    out += v.toString(16).padStart(2, "0");
  }
  return out.toUpperCase();
}

type Pt = [number, number];
type Poly = { pts: Pt[]; closed: boolean };
type Rect = { x0: number; y0: number; x1: number; y1: number };

// ── Path data ─────────────────────────────────────────────────────────────

/** Parse the pipeline's path data (absolute M / L with implicit line-tos, optional Z). */
export function parse(d: string): Poly[] {
  const out: Poly[] = [];
  if (!d) return out;
  for (const sub of d.split("M")) {
    if (!sub) continue;
    const closed = sub.includes("Z");
    const nums = sub.replace(/[LZ]/g, " ").trim().split(/\s+/).map(Number);
    const pts: Pt[] = [];
    for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
    if (pts.length >= 2) out.push({ pts, closed });
  }
  return out;
}

const f1 = (v: number) => {
  const s = (Math.round(v * 10) / 10).toFixed(1);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
};

export function serialise(polys: Poly[]): string {
  let s = "";
  for (const p of polys) {
    if (p.pts.length < 2) continue;
    s += `M${f1(p.pts[0][0])} ${f1(p.pts[0][1])}L`;
    for (let i = 1; i < p.pts.length; i++) s += (i > 1 ? " " : "") + `${f1(p.pts[i][0])} ${f1(p.pts[i][1])}`;
    if (p.closed) s += "Z";
  }
  return s;
}

// ── Coast smoothing ───────────────────────────────────────────────────────

/** Chaikin corner cutting, `n` rounds: each vertex becomes two points a quarter of the way
 * towards its neighbours, so the trace's cell-sized facets round into a coastline that stays
 * within a fraction of a cell of the data; then thinned to within `tol` cells (about 0.4 px on
 * the plate) to keep the file near its unsmoothed size. Open ends and vertices on `frame` (the
 * grid's outer edge, where the water rings close) stay put, so water fills still meet the frame
 * square and the shoreline, cut the same way, stays on the edge of the water fill. */
export function smoothCoast(polys: Poly[], frame: Rect | null, n = 3, tol = 0.15): Poly[] {
  const e = 0.01;
  const pinned = (p: Pt) =>
    !!frame && (Math.abs(p[0] - frame.x0) < e || Math.abs(p[0] - frame.x1) < e || Math.abs(p[1] - frame.y0) < e || Math.abs(p[1] - frame.y1) < e);
  return polys.map(({ pts, closed }) => {
    for (let k = 0; k < n && pts.length >= 3; k++) {
      const N = pts.length;
      const next: Pt[] = [];
      for (let i = 0; i < N; i++) {
        const v = pts[i];
        if ((!closed && (i === 0 || i === N - 1)) || pinned(v)) {
          next.push(v);
          continue;
        }
        const a = pts[(i + N - 1) % N];
        const b = pts[(i + 1) % N];
        next.push([0.75 * v[0] + 0.25 * a[0], 0.75 * v[1] + 0.25 * a[1]], [0.75 * v[0] + 0.25 * b[0], 0.75 * v[1] + 0.25 * b[1]]);
      }
      pts = next;
    }
    return { pts: n ? thin(pts, closed, tol, pinned) : pts, closed };
  });
}

/** Douglas–Peucker: drop vertices within `tol` (grid units) of the line through their kept
 * neighbours. Corner cutting doubles the vertices each round, most of them all but
 * collinear; this keeps the curve and the file size. Pinned vertices are always kept. */
function thin(pts: Pt[], closed: boolean, tol: number, pinned: (p: Pt) => boolean): Pt[] {
  if (pts.length < 4) return pts;
  const src = closed ? [...pts, pts[0]] : pts;
  const keep = new Uint8Array(src.length);
  keep[0] = keep[src.length - 1] = 1;
  src.forEach((p, i) => {
    if (pinned(p)) keep[i] = 1;
  });
  const t2 = tol * tol;
  const stack: [number, number][] = [];
  // Split at every pinned vertex first, then simplify each span.
  let prev = 0;
  for (let i = 1; i < src.length; i++)
    if (keep[i]) {
      stack.push([prev, i]);
      prev = i;
    }
  while (stack.length) {
    const [i, j] = stack.pop()!;
    const [ax, ay] = src[i];
    const dx = src[j][0] - ax;
    const dy = src[j][1] - ay;
    const L = dx * dx + dy * dy;
    let worst = -1;
    let at = -1;
    for (let k = i + 1; k < j; k++) {
      const px = src[k][0] - ax;
      const py = src[k][1] - ay;
      // Squared distance to the segment (to the chord's line when it is long enough).
      const u = L > 0 ? Math.max(0, Math.min(1, (px * dx + py * dy) / L)) : 0;
      const ex = px - u * dx;
      const ey = py - u * dy;
      const d = ex * ex + ey * ey;
      if (d > worst) {
        worst = d;
        at = k;
      }
    }
    if (worst > t2) {
      keep[at] = 1;
      stack.push([i, at], [at, j]);
    }
  }
  const out = src.filter((_, i) => keep[i]);
  if (closed) out.pop();
  return out.length >= 3 || !closed ? out : pts;
}

/** Bounding box of a set of polygons (the water rings' box is the grid's frame). */
function bounds(polys: Poly[]): Rect | null {
  if (!polys.length) return null;
  const r: Rect = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const p of polys)
    for (const [x, y] of p.pts) {
      if (x < r.x0) r.x0 = x;
      if (x > r.x1) r.x1 = x;
      if (y < r.y0) r.y0 = y;
      if (y > r.y1) r.y1 = y;
    }
  return r;
}

// ── Clipping (static artwork only) ────────────────────────────────────────

const inside = (p: Pt, r: Rect) => p[0] >= r.x0 && p[0] <= r.x1 && p[1] >= r.y0 && p[1] <= r.y1;

/** Lines: keep the runs that come within the rectangle (one vertex past each crossing). */
function clipLines(polys: Poly[], r: Rect): Poly[] {
  const out: Poly[] = [];
  for (const p of polys) {
    const pts = p.closed ? [...p.pts, p.pts[0]] : p.pts;
    if (pts.every((q) => inside(q, r))) {
      out.push(p);
      continue;
    }
    let run: Pt[] = [];
    for (let i = 0; i < pts.length; i++) {
      const near = inside(pts[i], r) || (i > 0 && inside(pts[i - 1], r)) || (i + 1 < pts.length && inside(pts[i + 1], r));
      if (near) run.push(pts[i]);
      else if (run.length) {
        if (run.length >= 2) out.push({ pts: run, closed: false });
        run = [];
      }
    }
    if (run.length >= 2) out.push({ pts: run, closed: false });
  }
  return out;
}

/** Fills: Sutherland–Hodgman per ring. Even-odd fills stay exact, since clipping each ring to
 * the rectangle distributes over their symmetric difference. */
function clipRings(polys: Poly[], r: Rect): Poly[] {
  const out: Poly[] = [];
  const edges: [(p: Pt) => boolean, (a: Pt, b: Pt) => Pt][] = [
    [(p) => p[0] >= r.x0, (a, b) => [r.x0, a[1] + ((b[1] - a[1]) * (r.x0 - a[0])) / (b[0] - a[0])]],
    [(p) => p[0] <= r.x1, (a, b) => [r.x1, a[1] + ((b[1] - a[1]) * (r.x1 - a[0])) / (b[0] - a[0])]],
    [(p) => p[1] >= r.y0, (a, b) => [a[0] + ((b[0] - a[0]) * (r.y0 - a[1])) / (b[1] - a[1]), r.y0]],
    [(p) => p[1] <= r.y1, (a, b) => [a[0] + ((b[0] - a[0]) * (r.y1 - a[1])) / (b[1] - a[1]), r.y1]],
  ];
  for (const p of polys) {
    let pts = p.pts;
    for (const [keep, cut] of edges) {
      if (!pts.length) break;
      const next: Pt[] = [];
      for (let i = 0; i < pts.length; i++) {
        const a = pts[(i + pts.length - 1) % pts.length];
        const b = pts[i];
        if (keep(b)) {
          if (!keep(a)) next.push(cut(a, b));
          next.push(b);
        } else if (keep(a)) next.push(cut(a, b));
      }
      pts = next;
    }
    if (pts.length >= 3) out.push({ pts, closed: true });
  }
  return out;
}

// ── Ink: deterministic value noise in grid units ─────────────────────────

function seedOf(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return h >>> 0;
}

function lattice(seed: number, x: number, y: number): number {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) + seed;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth value noise in [0, 1), two octaves; identical in Node and every browser. */
export function inkNoise(seed: number, x: number, y: number, scale: number): number {
  let v = 0;
  let a = 0.65;
  let s = scale;
  for (let o = 0; o < 2; o++) {
    const fx = x / s;
    const fy = y / s;
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    const ux = tx * tx * (3 - 2 * tx);
    const uy = ty * ty * (3 - 2 * ty);
    const k = seed + o * 1013;
    const n0 = lattice(k, ix, iy) * (1 - ux) + lattice(k, ix + 1, iy) * ux;
    const n1 = lattice(k, ix, iy + 1) * (1 - ux) + lattice(k, ix + 1, iy + 1) * ux;
    v += a * (n0 * (1 - uy) + n1 * uy);
    a = 0.35;
    s /= 2.7;
  }
  return v;
}

/** Split lines where the ink field crosses the threshold (runs share their end vertex). */
function splitInk(polys: Poly[], heavy: (p: Pt) => boolean): [Poly[], Poly[]] {
  return splitRuns(polys, (pts) => pts.map(heavy));
}

/** Split lines into [false-runs, true-runs] by per-vertex flags. */
function splitRuns(polys: Poly[], flagsOf: (pts: Pt[]) => boolean[]): [Poly[], Poly[]] {
  const lo: Poly[] = [];
  const hi: Poly[] = [];
  for (const p of polys) {
    const pts = p.closed ? [...p.pts, p.pts[0]] : p.pts;
    const k = flagsOf(pts);
    if (k.every((v) => v === k[0])) {
      (k[0] ? hi : lo).push(p);
      continue;
    }
    let s = 0;
    for (let i = 1; i <= pts.length; i++) {
      if (i === pts.length || k[i] !== k[s]) {
        const run = pts.slice(s, Math.min(i, pts.length - 1) + 1);
        if (run.length >= 2) (k[s] ? hi : lo).push({ pts: run, closed: false });
        s = i;
      }
    }
  }
  return [lo, hi];
}

/** Per-vertex "over deep shade" flags for one contour: the ground tone is averaged along the
 * line (±SMOOTH grid units of arc), switched with hysteresis around `below`, and runs shorter
 * than MIN_RUN grid units are absorbed by their neighbours, so the ink changes colour once where
 * a line enters a shadow rather than flickering along its edge. */
function darkFlags(toneAt: (x: number, y: number) => number, below: number) {
  const SMOOTH = 2.5;
  const MIN_RUN = 6;
  const BAND = 0.04;
  return (pts: Pt[]): boolean[] => {
    const n = pts.length;
    const s = new Float64Array(n);
    for (let i = 1; i < n; i++) s[i] = s[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    const t = pts.map((p) => toneAt(p[0], p[1]));
    const m = new Float64Array(n);
    let a = 0;
    let b = 0;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      while (b < n && s[b] <= s[i] + SMOOTH) sum += t[b++];
      while (s[a] < s[i] - SMOOTH) sum -= t[a++];
      m[i] = sum / (b - a);
    }
    const k: boolean[] = new Array(n);
    let on = m[0] < below;
    for (let i = 0; i < n; i++) {
      if (on && m[i] > below + BAND) on = false;
      else if (!on && m[i] < below - BAND) on = true;
      k[i] = on;
    }
    // Absorb short runs (repeat until stable; each pass merges the shortest offenders).
    for (let pass = 0; pass < 4; pass++) {
      let changed = false;
      let st = 0;
      for (let i = 1; i <= n; i++) {
        if (i === n || k[i] !== k[st]) {
          const len = s[Math.min(i, n - 1)] - s[st];
          if (len < MIN_RUN && (st > 0 || i < n)) {
            for (let j = st; j < i; j++) k[j] = !k[j];
            changed = true;
          }
          st = i;
        }
      }
      if (!changed) break;
    }
    return k;
  };
}

// ── Survey grid ───────────────────────────────────────────────────────────

export function gridPath(s: RenderStudy): string {
  const sp = s.gridSpacing;
  const out: string[] = [];
  for (let E = Math.ceil(s.originX / sp) * sp; E < s.originX + s.cols * s.cell; E += sp) {
    out.push(`M${f1((E - s.originX) / s.cell)} 0V${s.rows}`);
  }
  for (let N = Math.ceil((s.originY - s.rows * s.cell) / sp) * sp; N < s.originY; N += sp) {
    out.push(`M0 ${f1((s.originY - N) / s.cell)}H${s.cols}`);
  }
  return out.join("");
}

// ── Render ────────────────────────────────────────────────────────────────

const LINE = "fill:none;vector-effect:non-scaling-stroke;stroke-linejoin:round;stroke-linecap:round;";
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;

/** Grouped geometry of a study under a treatment; `svg()` turns it into markup. */
export function renderSvg(c: ContoursV2, s: RenderStudy, t: Treatment, o: RenderOptions = {}): string {
  const v = s.view;
  let clipL = (p: Poly[]) => p;
  let clipR = (p: Poly[]) => p;
  if (o.clip) {
    // Margin covers rotation and wide-plate slice overhang (none of the studies is rotated).
    const m = Math.max(v.w, v.h) * (s.rot ? 0.45 : 0.04) + 2;
    const r: Rect = { x0: v.x - m, y0: v.y - m, x1: v.x + v.w + m, y1: v.y + v.h + m };
    clipL = (p) => clipLines(p, r);
    clipR = (p) => clipRings(p, r);
  }
  const lines = (d: string | undefined) => clipL(parse(d ?? ""));
  const fills = (d: string | undefined) => clipR(parse(d ?? ""));
  // The coast: smoothed whole, then clipped. Water and shoreline share the frame they pin to.
  const waterRaw = parse(c.water?.d ?? "");
  const frame = bounds(waterRaw);
  const water = serialise(clipR(smoothCoast(waterRaw, frame)));
  const shoreline = serialise(clipL(smoothCoast(parse(c.shoreline?.d ?? ""), frame)));

  const preset = PRESET.aquatint;
  const night = o.night ?? 0;
  const lineSet = preset.lines.set;
  const isIndex = (e: number) => near(e % s.indexInterval, 0) || near(e % s.indexInterval, s.indexInterval);
  const secEvery = s.interval * t.secondary.every;
  const nClass = 4;
  const domByClass: Poly[][] = Array.from({ length: nClass }, () => []);
  const secOpen: Poly[] = [];
  const secCrowd: Poly[] = [];
  const inked = preset.lines.opacity > 0;
  // Continuous plates: the intermediate level between each pair of adjacent primaries: the real
  // contour level nearest their midpoint (ties to the lower), strictly between them.
  const intermediate = new Map<number, number>(); // level → distance to its primaries (m)
  if (o.inks) {
    const prim = [...t.dominant].sort((a, b) => a - b);
    const have = c.levels.map((l) => l.elev);
    for (let i = 0; i + 1 < prim.length; i++) {
      const [a, b] = [prim[i], prim[i + 1]];
      const mid = (a + b) / 2;
      let best: number | null = null;
      for (const e of have) if (e > a + 1e-6 && e < b - 1e-6 && (best === null || Math.abs(e - mid) < Math.abs(best - mid) - 1e-6)) best = e;
      if (best !== null) intermediate.set(best, Math.min(best - a, b - best));
    }
  }
  // Line spacing on screen between an intermediate and its primaries, per slope class (upper
  // bound of the class's slope), on the smallest plate (349 CSS px across the frame): runs
  // where it would fall under MIN_GAP px are left out.
  const MIN_GAP = 5;
  const breaks = c.slopeBreaks ?? [4, 9, 18];
  const classMax = [...breaks, 35];
  const pxPerUnit = 349 / v.w;
  const roomy = (dz: number, k: number) => (dz / Math.tan((classMax[Math.min(k, classMax.length - 1)] * Math.PI) / 180) / s.cell) * pxPerUnit >= MIN_GAP;
  const interLines: Poly[] = [];
  for (const lv of c.levels) {
    const runs = lv.runs ?? [lv.d ?? "", "", "", ""];
    const dominant = o.inks
      ? t.dominant.some((e) => near(e, lv.elev))
      : inked && (lineSet === "index" ? isIndex(lv.elev) : t.dominant.some((e) => near(e, lv.elev)));
    const onStep = (e: number, step: number) => near(e % step, 0) || near(e % step, step);
    const inter = o.inks && !dominant ? intermediate.get(lv.elev) : undefined;
    const secondary = !!o.secondaries && !dominant && onStep(lv.elev, secEvery);
    if (!dominant && !secondary && inter === undefined) continue;
    runs.forEach((d, k) => {
      if (!d) return;
      const polys = lines(d);
      if (dominant) domByClass[Math.min(k, nClass - 1)].push(...polys);
      else if (inter !== undefined && roomy(inter, k)) interLines.push(...polys);
      else if (secondary) (k >= t.secondary.crowdFrom ? secCrowd : secOpen).push(...polys);
    });
  }

  const seed = seedOf(s.id);
  const heavy = (p: Pt) => inkNoise(seed, p[0], p[1], 26) > 0.55;

  const parts: string[] = [];
  const path = (d: string, style: string, cls = "") => {
    if (d) parts.push(`<path${cls ? ` class="${cls}"` : ""} d="${d}" style="${style}"/>`);
  };
  const fill = (col: string, op = 1) => `fill:${col};fill-opacity:${+op.toFixed(3)};fill-rule:evenodd;stroke:none`;
  const stroke = (col: string, w: number, op: number) =>
    `${LINE}stroke:${col};stroke-width:${w}px;stroke-opacity:${+op.toFixed(3)}`;

  let ground = mix(PAPER, NIGHT.ground, night);
  if (o.inks) {
    const k = o.inks;
    // Past the edge of the grid (only reachable by panning in Explore) reads as open water.
    ground = k.water;
    const L = k.lines;
    const sc = k.lineScale;
    // Image placement keeps 3 decimals: the terraced image sits on a pixel grid (1/scale).
    const f3 = o.terraced ? (v: number) => String(+v.toFixed(3)) : f1;
    const img = (r: NonNullable<RenderOptions["raster"]>, cls: string) =>
      parts.push(
        `<image href="${r.href}"${cls ? ` class="${cls}"` : ""} x="${f3(r.x)}" y="${f3(r.y)}" width="${f3(r.w)}" height="${f3(r.h)}" preserveAspectRatio="none"/>`,
      );
    if (o.raster) img(o.raster, o.terraced ? "lt-oblique" : "");
    if (o.terraced?.plan) img(o.terraced.plan, "lt-plan");
    if (!o.terraced) path(water, fill(k.water));
    if (o.grid) path(gridPath(s), `${LINE}stroke:${k.line};stroke-width:0.5px;stroke-opacity:${+(0.1 * sc).toFixed(3)}`, "lt-grid");
    // Explore only: every other level as hairlines (crowded steep runs dropped on small plates).
    path(serialise(secCrowd), stroke(k.line, 0.55, 0.3 * sc), "lt-sec lt-crowd");
    path(serialise(secOpen), stroke(k.line, 0.55, 0.36 * sc), "lt-sec");
    // At rest: intermediate, then primary; each split where it crosses deep shade.
    const dark = o.toneAt ? darkFlags(o.toneAt, k.darkBelow) : null;
    const inked2 = (polys: Poly[], w: number, op: number) => {
      const [onLight, onDark] = dark ? splitRuns(polys, dark) : [polys, []];
      path(serialise(onLight), stroke(k.line, w, op), "lt-pri");
      path(serialise(onDark), stroke(k.lineOnDark, w, op * k.darkOpacity), "lt-pri");
    };
    if (o.primaries) inked2(interLines, L.intermediate.width, L.intermediate.opacity * sc);
    const weight = [0.9, 1, 1.06, 1.12];
    if (o.primaries) domByClass.forEach((polys, j) => {
      const [lo, hi] = splitInk(polys, heavy);
      const w = +(L.primary.width * weight[j]).toFixed(2);
      inked2(lo, w, L.primary.opacity * sc * 0.88);
      inked2(hi, w, L.primary.opacity * sc);
    });
    // The coast as a lichen hairline: the land simply stops, no ink outline.
    if (!o.terraced) path(shoreline, stroke(LICHEN, t.shore.width, t.shore.opacity * sc));
  } else {
    for (const sh of o.shade ?? []) if (sh.opacity > 0.005) path(serialise(fills(sh.d)), fill(sh.fill, sh.opacity));
    path(water, fill(mix(t.water, NIGHT.water, night)));
    const ink = mix(INK, NIGHT.line, night);
    if (o.grid) path(gridPath(s), `${LINE}stroke:${ink};stroke-width:0.5px;stroke-opacity:0.16`, "lt-grid");
    path(serialise(secCrowd), stroke(LICHEN, t.secondary.width * 0.85, t.secondary.crowdOpacity), "lt-sec lt-crowd");
    path(serialise(secOpen), stroke(LICHEN, t.secondary.width, t.secondary.opacity), "lt-sec");
    const lineOp = preset.lines.opacity * (1 - night) + NIGHT.lineOpacity * night;
    if (o.primaries) domByClass.forEach((polys, k) => {
      const [lo, hi] = splitInk(polys, heavy);
      const w = preset.lines.weights[k];
      path(serialise(lo), stroke(ink, w, lineOp * 0.85), "lt-pri");
      path(serialise(hi), stroke(ink, w, lineOp), "lt-pri");
    });
    const shoreOp = t.shore.opacity * (1 - night) + NIGHT.shoreOpacity * night;
    path(shoreline, stroke(mix(LICHEN, NIGHT.line, night), t.shore.width, shoreOp));
  }

  const cx = v.x + v.w / 2;
  const cy = v.y + v.h / 2;
  const big = Math.max(v.w, v.h) * 2;
  const head =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${v.x} ${v.y} ${v.w} ${v.h}" preserveAspectRatio="xMidYMid slice">` +
    // Small plates: crowded hairlines would alias into moiré, so they go (media queries in an
    // SVG image apply to the image's own size). The live plate uses a container query instead.
    (o.clip && o.secondaries ? "<style>@media (max-width:480px){.lt-crowd{display:none}}</style>" : "") +
    `<rect x="${f1(cx - big)}" y="${f1(cy - big)}" width="${f1(2 * big)}" height="${f1(2 * big)}" fill="${ground}"/>` +
    (s.rot ? `<g transform="rotate(${s.rot} ${f1(cx)} ${f1(cy)})">` : "<g>");
  return head + parts.join("") + "</g></svg>";
}
