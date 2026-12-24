/**
 * layers.bin (terrain/pipeline/layers.py): the finer surface the cut-paper plate is drawn from.
 * Two grids over the same ground as elevation.bin, stored as residuals of a plane prediction.
 */
export interface LayersMeta {
  /** Land cells per grid unit (one elevation.bin cell), each way; heights have half as many. */
  factor: number;
  cols: number;
  rows: number;
}

export interface Layers {
  /** Land share per cell, 0…15; the shoreline is the half level. */
  land: Uint8Array;
  /** The same for the resting plate: trimmed to the study's outline (layers.py). */
  rest: Uint8Array;
  cols: number;
  rows: number;
  /** Height 0…2047 (already on the study's gamma), carried on under the water. */
  height: Uint16Array;
  hCols: number;
  hRows: number;
  factor: number;
}

export const HEIGHT_MAX = 2047;
export const LAND_MAX = 15;

export const layersSize = (m: LayersMeta) => m.cols * m.rows + (m.cols / 2) * (m.rows / 2) * 2;

/** Undo the plane prediction, in place (values wrap in the array's own width). */
function integrate(a: Uint8Array | Uint16Array, cols: number, rows: number) {
  for (let x = 1; x < cols; x++) a[x] += a[x - 1];
  for (let r = 1; r < rows; r++) {
    const o = r * cols;
    a[o] += a[o - cols];
    for (let i = o + 1; i < o + cols; i++) a[i] += a[i - 1] + a[i - cols] - a[i - cols - 1];
  }
}

export function decodeLayers(buf: Uint8Array, m: LayersMeta): Layers {
  if (buf.length !== layersSize(m)) throw new Error("layers size mismatch");
  const hCols = m.cols / 2;
  const hRows = m.rows / 2;
  const n = hCols * hRows;
  const height = new Uint16Array(n);
  for (let i = 0; i < n; i++) height[i] = buf[i] | (buf[n + i] << 8);
  integrate(height, hCols, hRows);
  const land = buf.slice(2 * n);
  integrate(land, m.cols, m.rows);
  const rest = new Uint8Array(land.length);
  for (let i = 0; i < land.length; i++) {
    rest[i] = land[i] >> 4;
    land[i] &= 15;
  }
  return { land, rest, cols: m.cols, rows: m.rows, height, hCols, hRows, factor: m.factor };
}
