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

export interface StudyStyle {
  /** CSS declarations for ordinary contours, index contours, km grid and shoreline. */
  c: string;
  i: string;
  g: string;
  s: string;
  /** [fill, opacity] per elevation band, in band order. */
  bands: [string, number][];
  water: string;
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
  cols: number;
  rows: number;
  cell: number; // metres per grid unit
  originX: number;
  originY: number;
  geo: [number, number, number, number, number, number]; // a b c d e f
  view: Rect; // default viewport
  rot: number; // degrees clockwise about the viewport centre
  drift: [number, number];
  cycle: number; // seconds for one full ambient cycle (out and back)
  marker: [number, number];
  markerLabel: string | null;
  markerElevation: number | null;
  interval: number;
  indexInterval: number;
  min: number;
  max: number;
  maxVE: number;
  water: boolean;
  sigma: number; // pipeline smoothing, cells
  gridSpacing: number; // km grid spacing in metres
  style: StudyStyle;
  /** Elevation bands [from, to|null] in metres, as filled in the contour artwork. */
  bandRanges: [number, number | null][];
  /** Resting marker as [left%, top%] of the default viewport. */
  mk: [number, number];
}
