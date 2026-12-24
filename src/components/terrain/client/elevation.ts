/**
 * elevation.bin access (lazy; ~230 KB per study, 60–200 KB as the build's gzip copy; fetched
 * once per study and shared by the live light, Explore and Relief).
 * Row-major Int16 little-endian decimetres, -32768 = water / nodata. Values belong to cell
 * centres, so grid point (x, y) is interpolated at array position (x − 0.5, y − 0.5).
 */
import type { StudyData } from "./types";

export const NODATA = -32768;

export interface Elevation {
  cols: number;
  rows: number;
  data: Int16Array;
}

export type Sample = { kind: "land"; m: number } | { kind: "water" } | { kind: "outside" };

const cache = new Map<string, Promise<Elevation>>();

/** The grid's bytes: the build's gzip copy (elevation.bin.gz, decoded by the browser's own
 * DecompressionStream) where it can be read, else the raw file. Static hosting serves the .gz
 * as plain bytes; if a transport has already decoded it, the gzip magic is absent and the
 * bytes are used as they are. Any failure, or a wrong size, falls back to elevation.bin. */
export async function gridBytes(url: string, size: number): Promise<ArrayBuffer> {
  if (typeof DecompressionStream === "function") {
    try {
      const q = url.indexOf("?");
      const r = await fetch(q < 0 ? url + ".gz" : url.slice(0, q) + ".gz" + url.slice(q)); // keep ?v=
      if (r.ok) {
        let buf = await r.arrayBuffer();
        const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
        if (head[0] === 0x1f && head[1] === 0x8b) {
          buf = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
        }
        if (buf.byteLength === size) return buf;
      }
    } catch {
      /* fall back to the raw grid */
    }
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`elevation ${r.status}`);
  return r.arrayBuffer();
}

export function loadElevation(s: StudyData): Promise<Elevation> {
  let p = cache.get(s.id);
  if (!p) {
    p = gridBytes(s.assets.elevation, s.cols * s.rows * 2).then((buf) => {
      if (buf.byteLength !== s.cols * s.rows * 2) throw new Error("elevation size mismatch");
      const dv = new DataView(buf);
      const data = new Int16Array(s.cols * s.rows);
      for (let i = 0; i < data.length; i++) data[i] = dv.getInt16(i * 2, true);
      return { cols: s.cols, rows: s.rows, data };
    });
    p.catch(() => cache.delete(s.id));
    cache.set(s.id, p);
  }
  return p;
}

/** Bilinear elevation (m) at grid point (x, y). Over water / nodata, or outside the grid, it
 * says so rather than inventing a value; next to a shore it interpolates the land cells only. */
export function sampleAt(e: Elevation, x: number, y: number): Sample {
  if (!(x >= 0 && y >= 0 && x <= e.cols && y <= e.rows)) return { kind: "outside" };
  const fx = x - 0.5;
  const fy = y - 0.5;
  const clampC = (c: number) => Math.min(Math.max(c, 0), e.cols - 1);
  const clampR = (r: number) => Math.min(Math.max(r, 0), e.rows - 1);
  if (e.data[clampR(Math.round(fy)) * e.cols + clampC(Math.round(fx))] === NODATA) return { kind: "water" };
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  let sum = 0;
  let wsum = 0;
  for (let j = 0; j < 2; j++) {
    for (let i = 0; i < 2; i++) {
      const v = e.data[clampR(y0 + j) * e.cols + clampC(x0 + i)];
      if (v === NODATA) continue;
      const w = (i ? tx : 1 - tx) * (j ? ty : 1 - ty);
      sum += w * v;
      wsum += w;
    }
  }
  if (wsum <= 1e-9) return { kind: "water" };
  return { kind: "land", m: sum / wsum / 10 };
}
