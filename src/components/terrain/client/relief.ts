/**
 * Layered relief (SPEC §6.6 state D, lazy chunk).
 *
 * The same elevation.bin as the survey readout, prepared exactly as the pipeline prepares the
 * surface it contours (land-only normalised Gaussian, the manifest's sigma), shown as an
 * orthographic block diagram: contour lines and elevation bands on the surface, horizontal
 * contours on the cut sides. Renders only when something changes; nothing runs while idle.
 *
 * Renderers:
 *   relief-gl.ts      WebGL mesh with analytic contour lines (chosen; crisp at any angle)
 *   relief-canvas.ts  Canvas 2D stacked paper layers (fallback without WebGL; prototype B)
 */
import type { Elevation } from "./elevation";
import { NODATA } from "./elevation";
import type { Rect, StudyData } from "./types";

export interface ReliefHandle {
  kind: "webgl" | "canvas";
  setVE(v: number): void;
  /** Handle a key; true if it was used. */
  key(e: KeyboardEvent): boolean;
  destroy(): void;
}

export interface ReliefOptions {
  host: HTMLElement;
  before: Element;
  study: StudyData;
  elevation: Elevation;
  /** Grid-unit rectangle to model: what was on screen when relief opened. */
  region: Rect;
  ve: number;
  animate: boolean;
}

/** Prepared surface: vertices at cell centres over the region. */
export interface Surface {
  nx: number;
  ny: number;
  /** Grid coordinates of vertex (0, 0) — a cell centre. */
  x0: number;
  y0: number;
  /** Elevation (m) per vertex, smoothed on land; water holds its surface level. */
  z: Float32Array;
  water: Uint8Array;
  zmin: number;
  zmax: number;
  base: number;
  cx: number;
  cy: number;
}

export interface Pose {
  az: number; // degrees, turn of the model about the vertical
  el: number; // degrees above the horizon; 90 = plan view
  ve: number;
}

export interface Renderer {
  kind: "webgl" | "canvas";
  draw(pose: Pose, width: number, height: number, dpr: number): void;
  dispose(): void;
}

export function prepareSurface(s: StudyData, e: Elevation, region: Rect): Surface {
  const sigma = s.sigma;
  const pad = Math.ceil(sigma * 3);
  const c0 = Math.max(0, Math.floor(region.x));
  const r0 = Math.max(0, Math.floor(region.y));
  const c1 = Math.min(e.cols - 1, Math.ceil(region.x + region.w) - 1);
  const r1 = Math.min(e.rows - 1, Math.ceil(region.y + region.h) - 1);
  const pc0 = Math.max(0, c0 - pad);
  const pr0 = Math.max(0, r0 - pad);
  const pc1 = Math.min(e.cols - 1, c1 + pad);
  const pr1 = Math.min(e.rows - 1, r1 + pad);
  const W = pc1 - pc0 + 1;
  const H = pr1 - pr0 + 1;
  const h = new Float32Array(W * H);
  const land = new Uint8Array(W * H);
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) {
      const v = e.data[(pr0 + r) * e.cols + pc0 + c];
      if (v !== NODATA) {
        h[r * W + c] = v / 10;
        land[r * W + c] = 1;
      }
    }
  }

  // Water bodies: each connected region sits at the lowest land elevation on its shore.
  const level = new Float32Array(W * H);
  const seen = new Uint8Array(W * H);
  const stack: number[] = [];
  const comp: number[] = [];
  for (let i = 0; i < W * H; i++) {
    if (land[i] || seen[i]) continue;
    comp.length = 0;
    stack.push(i);
    seen[i] = 1;
    let shore = Infinity;
    while (stack.length) {
      const k = stack.pop()!;
      comp.push(k);
      const r = (k / W) | 0;
      const c = k - r * W;
      const nb = [c > 0 ? k - 1 : -1, c < W - 1 ? k + 1 : -1, r > 0 ? k - W : -1, r < H - 1 ? k + W : -1];
      for (const n of nb) {
        if (n < 0) continue;
        if (land[n]) shore = Math.min(shore, h[n]);
        else if (!seen[n]) {
          seen[n] = 1;
          stack.push(n);
        }
      }
    }
    const lv = Number.isFinite(shore) ? shore : Math.max(0, s.min);
    for (const k of comp) level[k] = lv;
  }

  // Land-only normalised Gaussian (as the pipeline's contour surface).
  const kernel = (sg: number) => {
    const rad = Math.max(1, Math.ceil(sg * 3));
    const ker = new Float32Array(rad * 2 + 1);
    for (let i = -rad; i <= rad; i++) ker[i + rad] = Math.exp(-(i * i) / (2 * sg * sg));
    return { rad, ker };
  };
  const blur = (src: Float32Array, sg: number) => {
    const { rad, ker } = kernel(sg);
    const tmp = new Float32Array(W * H);
    const out = new Float32Array(W * H);
    for (let r = 0; r < H; r++)
      for (let c = 0; c < W; c++) {
        let a = 0;
        let ws = 0;
        for (let k = -rad; k <= rad; k++) {
          const cc = c + k;
          if (cc < 0 || cc >= W) continue;
          a += src[r * W + cc] * ker[k + rad];
          ws += ker[k + rad];
        }
        tmp[r * W + c] = a / ws;
      }
    for (let r = 0; r < H; r++)
      for (let c = 0; c < W; c++) {
        let a = 0;
        let ws = 0;
        for (let k = -rad; k <= rad; k++) {
          const rr = r + k;
          if (rr < 0 || rr >= H) continue;
          a += tmp[rr * W + c] * ker[k + rad];
          ws += ker[k + rad];
        }
        out[r * W + c] = a / ws;
      }
    return out;
  };
  const hl = new Float32Array(W * H);
  const lf = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) {
    hl[i] = land[i] ? h[i] : 0;
    lf[i] = land[i];
  }
  const num = blur(hl, sigma);
  const den = blur(lf, sigma);


  const nx = c1 - c0 + 1;
  const ny = r1 - r0 + 1;
  const z = new Float32Array(nx * ny);
  const water = new Uint8Array(nx * ny);
  let zmin = Infinity;
  let zmax = -Infinity;
  for (let r = 0; r < ny; r++) {
    for (let c = 0; c < nx; c++) {
      const k = (r0 - pr0 + r) * W + (c0 - pc0 + c);
      const o = r * nx + c;
      if (land[k]) {
        z[o] = den[k] > 1e-6 ? num[k] / den[k] : h[k];
        zmin = Math.min(zmin, z[o]);
        zmax = Math.max(zmax, z[o]);
      } else {
        z[o] = level[k];
        water[o] = 1;
      }
    }
  }
  if (!Number.isFinite(zmin)) {
    zmin = 0;
    zmax = 1;
  }
  for (let i = 0; i < z.length; i++) if (water[i]) zmin = Math.min(zmin, z[i]);
  // A plinth below the lowest point, so the block reads as an object.
  const base = zmin - Math.max(s.interval * 1.5, (zmax - zmin) * 0.1);
  return {
    nx,
    ny,
    x0: c0 + 0.5,
    y0: r0 + 0.5,
    z,
    water,
    zmin,
    zmax,
    base,
    cx: c0 + 0.5 + (nx - 1) / 2,
    cy: r0 + 0.5 + (ny - 1) / 2,
  };
}

/** Orthographic projection shared by both renderers. Model space: X east, Z south, Y up,
 * in grid units; elevation scaled by ve / cellSize. Screen: x right, y down. */
export function projector(surf: Surface, cell: number, pose: Pose) {
  const a = (pose.az * Math.PI) / 180;
  const el = (pose.el * Math.PI) / 180;
  const ca = Math.cos(a);
  const sa = Math.sin(a);
  const ce = Math.cos(el);
  const se = Math.sin(el);
  const k = pose.ve / cell;
  return (gx: number, gy: number, zm: number): [number, number, number] => {
    const X = gx - surf.cx;
    const Z = gy - surf.cy;
    const Y = (zm - surf.base) * k;
    const Xr = X * ca - Z * sa;
    const Zr = X * sa + Z * ca;
    return [Xr, Zr * se - Y * ce, Zr * ce + Y * se];
  };
}

/** Screen fit: scale (px per grid unit) and centre so the whole block sits in the plate. */
export function fit(surf: Surface, cell: number, pose: Pose, width: number, height: number) {
  const P = projector(surf, cell, pose);
  const hx = (surf.nx - 1) / 2;
  const hy = (surf.ny - 1) / 2;
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  let d0 = Infinity;
  let d1 = -Infinity;
  for (const sx of [-hx, hx])
    for (const sy of [-hy, hy])
      for (const zm of [surf.base, surf.zmax]) {
        const [x, y, d] = P(surf.cx + sx, surf.cy + sy, zm);
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
        d0 = Math.min(d0, d);
        d1 = Math.max(d1, d);
      }
  const margin = 0.07;
  const scale = Math.min((width * (1 - 2 * margin)) / (x1 - x0), (height * (1 - 2 * margin)) / (y1 - y0));
  return { scale, ox: (x0 + x1) / 2, oy: (y0 + y1) / 2, d0, d1, P };
}

export function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.replace("#", ""), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export async function createRelief(o: ReliefOptions): Promise<ReliefHandle> {
  const surf = prepareSurface(o.study, o.elevation, o.region);
  const canvas = document.createElement("canvas");
  canvas.className = "tx-relief";
  canvas.setAttribute("aria-hidden", "true");
  o.host.insertBefore(canvas, o.before);

  let renderer: Renderer | null = null;
  const prefer = new URLSearchParams(location.search).get("relief");
  if (prefer !== "canvas") {
    const gl = await import("./relief-gl");
    renderer = gl.createGLRenderer(canvas, surf, o.study);
  }
  if (!renderer) {
    const c2d = await import("./relief-canvas");
    renderer = c2d.createCanvasRenderer(canvas, surf, o.study);
  }
  if (!renderer) {
    canvas.remove();
    throw new Error("No canvas renderer available");
  }
  const r: Renderer = renderer;

  const rest: Pose = { az: -24, el: 38, ve: o.ve };
  let pose: Pose = o.animate ? { az: 0, el: 90, ve: 1 } : { ...rest };
  let frame = 0;
  let anim = 0;
  let disposed = false;

  const render = () => {
    frame = 0;
    if (disposed) return;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    r.draw(pose, w, h, Math.min(2, devicePixelRatio || 1));
  };
  const request = () => {
    if (!frame) frame = requestAnimationFrame(render);
  };

  function tween(to: Partial<Pose>, ms: number) {
    cancelAnimationFrame(anim);
    const from = { ...pose };
    const target = { ...pose, ...to };
    if (ms <= 0) {
      pose = target;
      request();
      return;
    }
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / ms);
      const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      pose = {
        az: from.az + (target.az - from.az) * e,
        el: from.el + (target.el - from.el) * e,
        ve: from.ve + (target.ve - from.ve) * e,
      };
      render();
      if (k < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  }

  // Turn the model by dragging.
  let drag: { x: number; y: number; az: number; el: number } | null = null;
  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    cancelAnimationFrame(anim);
    drag = { x: e.clientX, y: e.clientY, az: pose.az, el: pose.el };
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drag) return;
    pose = {
      ...pose,
      az: drag.az + (e.clientX - drag.x) * 0.35,
      el: Math.min(90, Math.max(18, drag.el + (e.clientY - drag.y) * 0.25)),
    };
    request();
  });
  const end = () => (drag = null);
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);

  const ro = new ResizeObserver(request);
  ro.observe(canvas);

  requestAnimationFrame(() => canvas.classList.add("is-on"));
  if (o.animate) tween(rest, 1300);
  else request();

  return {
    kind: r.kind,
    setVE(v) {
      tween({ ve: v }, o.animate ? 450 : 0);
    },
    key(e) {
      const d = e.shiftKey ? 30 : 10;
      if (e.key === "ArrowLeft") tween({ az: pose.az - d }, 0);
      else if (e.key === "ArrowRight") tween({ az: pose.az + d }, 0);
      else if (e.key === "ArrowUp") tween({ el: Math.min(90, pose.el + 6) }, 0);
      else if (e.key === "ArrowDown") tween({ el: Math.max(18, pose.el - 6) }, 0);
      else return false;
      return true;
    },
    destroy() {
      disposed = true;
      cancelAnimationFrame(anim);
      cancelAnimationFrame(frame);
      ro.disconnect();
      r.dispose();
      canvas.remove();
    },
  };
}
