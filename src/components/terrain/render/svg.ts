/**
 * Living Terrain renderer: published study data + a treatment → SVG markup.
 *
 * Pure (no DOM, no Node APIs), so the very same code writes the build-time static.svg and draws
 * the live plate in the browser. Geometry is only ever selected, clipped and grouped here, never
 * moved: every line is a contour or shoreline traced by the pipeline from real elevation data.
 * The art direction lives in stroke weight, opacity and grouping.
 */
import { INK, LICHEN, PAPER, type Treatment } from "./treatments.ts";

export interface ContoursV2 {
  version?: number;
  cols: number;
  rows: number;
  interval: number;
  indexInterval: number;
  slopeBreaks?: number[];
  levels: { elev: number; index: boolean; runs?: string[]; d?: string }[];
  shade?: { rings: { q: number; value: number; d: string }[] };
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
  const lo: Poly[] = [];
  const hi: Poly[] = [];
  for (const p of polys) {
    const pts = p.closed ? [...p.pts, p.pts[0]] : p.pts;
    const k = pts.map(heavy);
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
  let lines = (d: string | undefined) => parse(d ?? "");
  let fills = (d: string | undefined) => parse(d ?? "");
  if (o.clip) {
    // Margin covers rotation and wide-plate slice overhang (none of the studies is rotated).
    const m = Math.max(v.w, v.h) * (s.rot ? 0.45 : 0.04) + 2;
    const r: Rect = { x0: v.x - m, y0: v.y - m, x1: v.x + v.w + m, y1: v.y + v.h + m };
    lines = (d) => clipLines(parse(d ?? ""), r);
    fills = (d) => clipRings(parse(d ?? ""), r);
  }

  const dominantEvery = t.dominant.every ?? s.indexInterval;
  const secEvery = s.interval * t.secondary.every;
  const nClass = 4;
  const domByClass: Poly[][] = Array.from({ length: nClass }, () => []);
  const secOpen: Poly[] = [];
  const secCrowd: Poly[] = [];
  for (const lv of c.levels) {
    const runs = lv.runs ?? [lv.d ?? "", "", "", ""];
    const dominant = near(lv.elev % dominantEvery, 0) || near(lv.elev % dominantEvery, dominantEvery);
    const secondary = !dominant && (near(lv.elev % secEvery, 0) || near(lv.elev % secEvery, secEvery));
    if (!dominant && !secondary) continue;
    runs.forEach((d, k) => {
      if (!d) return;
      const polys = lines(d);
      if (dominant) domByClass[Math.min(k, nClass - 1)].push(...polys);
      else (k >= t.secondary.crowdFrom ? secCrowd : secOpen).push(...polys);
    });
  }

  const seed = seedOf(s.id);
  const heavy = (p: Pt) => inkNoise(seed, p[0], p[1], t.dominant.inkScale) > 1 - t.dominant.inkShare;

  const parts: string[] = [];
  const path = (d: string, style: string, cls = "") => {
    if (d) parts.push(`<path${cls ? ` class="${cls}"` : ""} d="${d}" style="${style}"/>`);
  };
  const fill = (col: string, op = 1) => `fill:${col};fill-opacity:${op};fill-rule:evenodd;stroke:none`;
  const stroke = (col: string, w: number, op: number) => `${LINE}stroke:${col};stroke-width:${w}px;stroke-opacity:${op}`;

  path(serialise(fills(c.water?.d)), fill(t.water));
  const rings = c.shade?.rings ?? [];
  for (const sh of t.shade) {
    const ring = rings.find((r) => r.q === sh.q);
    if (ring) path(serialise(fills(ring.d)), fill(sh.fill, sh.opacity));
  }
  if (o.grid) path(gridPath(s), `${LINE}stroke:${INK};stroke-width:0.5px;stroke-opacity:0.16`, "lt-grid");
  path(serialise(secCrowd), stroke(LICHEN, t.secondary.width * 0.85, t.secondary.crowdOpacity), "lt-crowd");
  path(serialise(secOpen), stroke(LICHEN, t.secondary.width, t.secondary.opacity));
  domByClass.forEach((polys, k) => {
    const [lo, hi] = splitInk(polys, heavy);
    const w = t.dominant.weights[k];
    path(serialise(lo), stroke(INK, w, t.dominant.ink[0]));
    path(serialise(hi), stroke(INK, w, t.dominant.ink[1]));
  });
  path(serialise(lines(c.shoreline?.d)), stroke(INK, t.shore.width, t.shore.opacity));

  const cx = v.x + v.w / 2;
  const cy = v.y + v.h / 2;
  const big = Math.max(v.w, v.h) * 2;
  const head =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${v.x} ${v.y} ${v.w} ${v.h}" preserveAspectRatio="xMidYMid slice">` +
    // Small plates: crowded hairlines would alias into moiré, so they go (media queries in an
    // SVG image apply to the image's own size). The live plate uses a container query instead.
    (o.clip ? "<style>@media (max-width:480px){.lt-crowd{display:none}}</style>" : "") +
    `<rect x="${f1(cx - big)}" y="${f1(cy - big)}" width="${f1(2 * big)}" height="${f1(2 * big)}" fill="${PAPER}"/>` +
    (s.rot ? `<g transform="rotate(${s.rot} ${f1(cx)} ${f1(cy)})">` : "<g>");
  return head + parts.join("") + "</g></svg>";
}
