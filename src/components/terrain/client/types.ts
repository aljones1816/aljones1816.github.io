/**
 * The per-study data the Living Terrain client needs. Built at compile time from the manifests
 * in src/data/terrain (see ../studies.ts) and embedded once in the page as JSON.
 * All positions are grid units (x = column, y = row; see docs/TERRAIN_CONTRACT.md).
 */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}


export interface StudyData {
  id: string;
  n: number; // 1-based study number
  /** Precomputed display strings. */
  fig: string; // "Fig. 02 / Terrain study"
  caption: string; // "Santa Ynez Mountains, California"
  label: string; // accessible description of the artwork
  title: string;
  spot: string; // spot-height label next to the resting marker, e.g. "1213 m"
  assets: { art: string; contours: string; elevation: string };
  /** Cut-paper studies (render/cut/): the finer surface they are drawn from. */
  layers?: { url: string; factor: number; cols: number; rows: number };
  cols: number;
  rows: number;
  cell: number; // metres per grid unit
  originX: number;
  originY: number;
  geo: [number, number, number, number, number, number]; // a b c d e f
  view: Rect; // default viewport: the treatment's frame, a window into the grid
  rot: number; // degrees clockwise about the viewport centre
  drift: [number, number];
  cycle: number; // seconds for one full ambient cycle (out and back)
  marker: [number, number];
  markerLabel: string | null;
  markerElevation: number | null;
  /** Curated biome key and optional palette override from the manifest (resolved by terraced/palettes.ts). */
  biome: string | null;
  paletteId: string | null;
  interval: number;
  indexInterval: number;
  min: number;
  max: number;
  maxVE: number;
  water: boolean;
  sigma: number; // pipeline smoothing, cells
  gridSpacing: number; // survey-grid spacing in metres (Explore only)
  /** Resting marker as [left%, top%] of the default viewport. */
  mk: [number, number];
  /** IANA time zone of the place (local time in the sky caption). */
  timeZone: string;
  /** [lon, lat] of the frame centre: where the sun and moon are computed for. */
  lonLat: [number, number];
}
