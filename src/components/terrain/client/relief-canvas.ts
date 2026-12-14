/**
 * Relief renderer B (prototype; used only when WebGL is unavailable): a stacked paper model.
 * Each contour interval is a flat slab cut to the shape of the land above that level, lifted
 * by its elevation and drawn low to high, so higher layers sit on and hide lower ones, as in
 * an architect's contour model. Canvas 2D only; slabs are cut at half-cell resolution.
 */
import type { StudyData } from "./types";
import { fit, type Pose, type Renderer, type Surface } from "./relief";

const SS = 2; // sub-cells per cell for smoother slab edges

export function createCanvasRenderer(canvas: HTMLCanvasElement, surf: Surface, s: StudyData): Renderer | null {
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const { nx, ny, z, water } = surf;
  const W = nx * SS;
  const H = ny * SS;
  // Bilinear elevation and nearest water flag at sub-cell centres.
  const zs = new Float32Array(W * H);
  const ws = new Uint8Array(W * H);
  for (let j = 0; j < H; j++) {
    const fy = Math.min(ny - 1, Math.max(0, (j + 0.5) / SS - 0.5));
    const y0 = Math.min(ny - 2, Math.floor(fy));
    const ty = fy - y0;
    for (let i = 0; i < W; i++) {
      const fx = Math.min(nx - 1, Math.max(0, (i + 0.5) / SS - 0.5));
      const x0 = Math.min(nx - 2, Math.floor(fx));
      const tx = fx - x0;
      const a = z[y0 * nx + x0];
      const b = z[y0 * nx + x0 + 1];
      const c = z[(y0 + 1) * nx + x0];
      const d = z[(y0 + 1) * nx + x0 + 1];
      zs[j * W + i] = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
      ws[j * W + i] = water[Math.round(fy) * nx + Math.round(fx)];
    }
  }
  // Grid coordinates of the region's top-left corner.
  const gx0 = surf.x0 - 0.5;
  const gy0 = surf.y0 - 0.5;
  const runs = (keep: (k: number) => boolean) => {
    const p = new Path2D();
    for (let j = 0; j < H; j++) {
      let start = -1;
      for (let i = 0; i <= W; i++) {
        const on = i < W && keep(j * W + i);
        if (on && start < 0) start = i;
        else if (!on && start >= 0) {
          p.rect(gx0 + start / SS, gy0 + j / SS, (i - start) / SS + 0.02, 1 / SS + 0.02);
          start = -1;
        }
      }
    }
    return p;
  };

  type Slab = { from: number; to: number; path: Path2D; index: boolean; water?: boolean };
  const slabs: Slab[] = [];
  const all = runs(() => true);
  const floor0 = Math.floor(surf.zmin / s.interval) * s.interval;
  slabs.push({ from: surf.base, to: floor0, path: all, index: false });
  // The slab cut at level L (the land at or above L) rests on the one below and tops out at L.
  for (let L = floor0 + s.interval; L <= surf.zmax; L += s.interval) {
    slabs.push({
      from: L - s.interval,
      to: L,
      path: runs((k) => zs[k] >= L),
      index: Math.abs(L % s.indexInterval) < 1e-6,
    });
  }
  // Water surfaces, each at its own level, slotted into the stack.
  const levels = new Set<number>();
  for (let k = 0; k < W * H; k++) if (ws[k]) levels.add(Math.round(zs[k] * 10) / 10);
  for (const lv of levels) {
    slabs.push({ from: lv, to: lv, path: runs((k) => ws[k] === 1 && Math.abs(zs[k] - lv) < 0.06), index: false, water: true });
  }
  slabs.sort((a, b) => a.to - b.to || (a.water ? 1 : 0) - (b.water ? 1 : 0));

  const band = (L: number) => {
    let col = "#E7E8DE";
    s.bandRanges.forEach(([from, to], i) => {
      if (L >= from && (to === null || L < to)) {
        const [c, o] = s.style.bands[Math.min(i, s.style.bands.length - 1)] ?? ["#D2D9CB", 0.55];
        col = mixHex("#E7E8DE", c, o);
      }
    });
    return col;
  };

  return {
    kind: "canvas",
    draw(pose: Pose, w: number, h: number, dpr: number) {
      const Wp = Math.round(w * dpr);
      const Hp = Math.round(h * dpr);
      if (canvas.width !== Wp || canvas.height !== Hp) {
        canvas.width = Wp;
        canvas.height = Hp;
      }
      const f = fit(surf, s.cell, pose, w, h);
      const a = (pose.az * Math.PI) / 180;
      const el = (pose.el * Math.PI) / 180;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const ce = Math.cos(el);
      const se = Math.sin(el);
      const k = pose.ve / s.cell;
      const sc = f.scale;
      const place = (zm: number) => {
        const Y = (zm - surf.base) * k;
        ctx.setTransform(
          dpr * sc * ca,
          dpr * sc * se * sa,
          dpr * sc * -sa,
          dpr * sc * se * ca,
          dpr * (w / 2 + sc * (-ca * surf.cx + sa * surf.cy - f.ox)),
          dpr * (h / 2 + sc * (se * (-sa * surf.cx - ca * surf.cy) - Y * ce - f.oy)),
        );
      };
      const liftPx = k * sc * ce;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = "#E7E8DE";
      ctx.fillRect(0, 0, Wp, Hp);
      for (const sl of slabs) {
        if (sl.water) {
          place(sl.to);
          ctx.fillStyle = s.style.water;
          ctx.fill(sl.path);
          continue;
        }
        const px = (sl.to - sl.from) * liftPx;
        const steps = Math.max(1, Math.ceil(px / 0.75));
        ctx.fillStyle = sl.index ? "#9AA79C" : "#BFC8BB";
        for (let i = 0; i < steps; i++) {
          place(sl.from + ((sl.to - sl.from) * i) / steps);
          ctx.fill(sl.path);
        }
        place(sl.to);
        ctx.fillStyle = band(sl.to);
        ctx.fill(sl.path);
      }
    },
    dispose() {
      canvas.width = canvas.height = 0;
    },
  };
}

function mixHex(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16);
  const pb = parseInt(b.slice(1), 16);
  const ch = (sh: number) => Math.round(((pa >> sh) & 255) * (1 - t) + ((pb >> sh) & 255) * t);
  return `rgb(${ch(16)} ${ch(8)} ${ch(0)})`;
}
