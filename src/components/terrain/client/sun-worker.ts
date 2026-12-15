/**
 * Lights a study's elevation grid off the main thread (render/shade.ts): illumination with
 * cast shadows for the sun or moon, posterised and traced into tone rings. The grid arrives
 * once per study and stays here, with its smoothed surfaces.
 */
import { surface, tones, type Light, type Surface, type ToneStep } from "../render/shade";

export interface ToneRequest {
  seq: number;
  id: string;
  cols: number;
  rows: number;
  cell: number;
  /** Sent with the first request for a study only. */
  data?: Int16Array;
  jobs: { light: Light; sigma: number; steps: ToneStep[] }[];
}

export interface ToneResponse {
  seq: number;
  paths?: string[][];
  ms?: number;
  error?: string;
}

const grids = new Map<string, { cols: number; rows: number; data: Int16Array }>();
const surfaces = new Map<string, Surface>();

self.onmessage = (ev: MessageEvent<ToneRequest>) => {
  const r = ev.data;
  const t0 = performance.now();
  try {
    if (r.data) grids.set(r.id, { cols: r.cols, rows: r.rows, data: r.data });
    const g = grids.get(r.id);
    if (!g) throw new Error("no elevation for " + r.id);
    const paths = r.jobs.map((job) => {
      const key = `${r.id}:${job.sigma}`;
      let s = surfaces.get(key);
      if (!s) surfaces.set(key, (s = surface(g, job.sigma)));
      return tones(s, r.cell, job.light, job.steps);
    });
    (self as unknown as Worker).postMessage({ seq: r.seq, paths, ms: performance.now() - t0 } satisfies ToneResponse);
  } catch (e) {
    (self as unknown as Worker).postMessage({ seq: r.seq, error: String(e) } satisfies ToneResponse);
  }
};
