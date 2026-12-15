/**
 * Lights a study's elevation grid off the main thread. Two kinds of job:
 *  - tones (the "aquatint" treatment): illumination with cast shadows, posterised and traced
 *    into tone rings (render/shade.ts);
 *  - raster (the continuous treatments): the per-cell light field printed through the active
 *    ramp (render/palette.ts), encoded here to an image data URL when the browser can
 *    (OffscreenCanvas), else returned as pixels for the page to encode.
 * The grid arrives once per study and stays here, with its smoothed surfaces and normals.
 */
import { surface, tones, type Light, type Surface, type ToneStep } from "../render/shade";
import { lattice, platePixels, STYLES, type Lattice, type StyleName } from "../render/palette";
import type { Sky } from "../render/sun";

export interface RasterJob {
  sky: Sky | null;
  style: StyleName;
  ve: number;
  sigma: number;
  /** Pixels per grid cell. */
  scale: number;
}

export interface ToneRequest {
  seq: number;
  id: string;
  cols: number;
  rows: number;
  cell: number;
  /** Sent with the first request for a study only. */
  data?: Int16Array;
  jobs: { light: Light; sigma: number; steps: ToneStep[] }[];
  raster?: RasterJob;
}

export interface ToneResponse {
  seq: number;
  paths?: string[][];
  /** Raster: an encoded image, or raw pixels when this worker cannot encode. */
  href?: string;
  rgba?: Uint8ClampedArray;
  w?: number;
  h?: number;
  /** Raster: tone position per grid cell (0–255), for the contours' ink. */
  tone?: Uint8Array;
  ms?: number;
  error?: string;
}

const grids = new Map<string, { cols: number; rows: number; data: Int16Array }>();
const surfaces = new Map<string, Surface>();
const lattices = new Map<string, Lattice>();

function surf(id: string, g: { cols: number; rows: number; data: Int16Array }, sigma: number) {
  const key = `${id}:${sigma}`;
  let s = surfaces.get(key);
  if (!s) surfaces.set(key, (s = surface(g, sigma)));
  return s;
}

/** Encode pixels as an image data URL inside the worker (WebP where supported, else PNG). */
async function encode(rgba: Uint8ClampedArray, w: number, h: number): Promise<string | null> {
  const G = globalThis as unknown as {
    OffscreenCanvas?: typeof OffscreenCanvas;
    FileReaderSync?: new () => { readAsDataURL(b: Blob): string };
  };
  if (!G.OffscreenCanvas || !G.FileReaderSync) return null;
  try {
    const c = new G.OffscreenCanvas(w, h);
    const ctx = c.getContext("2d");
    if (!ctx) return null;
    const img = ctx.createImageData(w, h);
    img.data.set(rgba);
    ctx.putImageData(img, 0, 0);
    const blob = await c.convertToBlob({ type: "image/webp", quality: 0.9 });
    return new G.FileReaderSync().readAsDataURL(blob);
  } catch {
    return null;
  }
}

self.onmessage = async (ev: MessageEvent<ToneRequest>) => {
  const r = ev.data;
  const t0 = performance.now();
  const post = (m: ToneResponse, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);
  try {
    if (r.data) grids.set(r.id, { cols: r.cols, rows: r.rows, data: r.data });
    const g = grids.get(r.id);
    if (!g) throw new Error("no elevation for " + r.id);
    if (r.raster) {
      const j = r.raster;
      const lk = `${r.id}:${j.sigma}:${j.ve}`;
      let L = lattices.get(lk);
      if (!L) lattices.set(lk, (L = lattice(surf(r.id, g, j.sigma), r.cell, j.ve)));
      const { raster: px, tone } = platePixels(L, j.sky, STYLES[j.style], j.ve, { scale: j.scale });
      const href = await encode(px.rgba, px.w, px.h);
      if (href) post({ seq: r.seq, href, w: px.w, h: px.h, tone, ms: performance.now() - t0 }, [tone.buffer]);
      else post({ seq: r.seq, rgba: px.rgba, w: px.w, h: px.h, tone, ms: performance.now() - t0 }, [px.rgba.buffer, tone.buffer]);
      return;
    }
    const paths = r.jobs.map((job) => tones(surf(r.id, g, job.sigma), r.cell, job.light, job.steps));
    post({ seq: r.seq, paths, ms: performance.now() - t0 });
  } catch (e) {
    post({ seq: r.seq, error: String(e) });
  }
};
