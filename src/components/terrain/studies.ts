/**
 * Build-time loader for the Living Terrain studies.
 *
 * Reads the pipeline's manifests (src/data/terrain) and the style block of each study's
 * static.svg, and reduces them to the compact StudyData the client needs. Nothing here
 * ships to the browser except the returned data.
 */
import fs from "node:fs";
import path from "node:path";
import indexJson from "../../data/terrain/index.json";
import type { StudyData, StudyStyle } from "./client/types";
import { markerPercent } from "./client/geom";

interface Manifest {
  id: string;
  title: string;
  caption: string;
  description: string;
  grid: { cols: number; rows: number; cellSizeMeters: number; originX: number; originY: number };
  geo: { a: number; b: number; c: number; d: number; e: number; f: number };
  elevation: {
    min: number;
    max: number;
    contourInterval: number;
    indexContourInterval: number;
    maxExaggeration: number;
  };
  water: { present: boolean };
  processing: { smoothing?: string };
  composition: {
    viewport: { x: number; y: number; w: number; h: number };
    defaultRotation: number;
    drift: { dx: number; dy: number };
    cycleSeconds: number;
    marker: { x: number; y: number };
    markerLabel?: string | null;
    markerElevation?: number | null;
  };
  assets: { staticArtwork: string; contours: string; elevationGrid: string };
}

const manifests = import.meta.glob<Manifest>("../../data/terrain/*-*.json", {
  eager: true,
  import: "default",
});

/**
 * Daily selection (SPEC §6.8, contract "Daily selection"). Kept as source text so the very
 * same function runs at build time and in the pre-paint inline script.
 * index = hash(YYYY-MM-DD in America/New_York) mod n; FNV-1a with a murmur3 finaliser so
 * consecutive dates spread evenly over small n.
 */
export const DAILY_PICK_SOURCE = `function (n, date) {
  var o = {};
  new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(date).forEach(function (p) { o[p.type] = p.value; });
  var s = o.year + "-" + o.month + "-" + o.day, h = 2166136261;
  for (var k = 0; k < s.length; k++) { h ^= s.charCodeAt(k); h = Math.imul(h, 16777619); }
  h ^= h >>> 16; h = Math.imul(h, 2246822507); h ^= h >>> 13; h = Math.imul(h, 3266489909); h ^= h >>> 16;
  return (h >>> 0) % n;
}`;

export const dailyIndex: (n: number, date: Date) => number = new Function(
  `return (${DAILY_PICK_SOURCE});`,
)();

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Pull the class rules and fill styles out of the pipeline's static.svg, so the live
 * renderer draws with exactly the same weights and tones as the first-paint artwork. */
function readStyle(svgPath: string, water: boolean): { style: StudyStyle; spacing: number | null } {
  const svg = fs.readFileSync(svgPath, "utf8");
  const rule = (cls: string, fallback: string) =>
    svg.match(new RegExp(`\\.${cls}\\{([^}]*)\\}`))?.[1] ?? fallback;
  const fills = [...svg.matchAll(/style="fill:(#[0-9A-Fa-f]{6})(?:;fill-opacity:([\d.]+))?;fill-rule:evenodd/g)].map(
    (m) => [m[1], m[2] ? Number(m[2]) : 1] as [string, number],
  );
  const waterFill = water && fills.length ? fills.shift()![0] : "#DADFD5";
  // Grid spacing: distance between the first two vertical km-grid lines.
  const g = svg.match(/class="g" d="M([\d.]+) [\d.]+V[\d.]+M([\d.]+) /);
  return {
    style: {
      c: rule("c", "stroke:#84998B;stroke-width:0.75px"),
      i: rule("i", "stroke:#263D41;stroke-width:1.3px;stroke-opacity:0.82"),
      g: rule("g", "stroke:#263D41;stroke-width:0.5px;stroke-opacity:0.13"),
      s: rule("s", "stroke:#263D41;stroke-width:0.9px;stroke-opacity:0.5"),
      bands: fills,
      water: waterFill,
    },
    spacing: g ? Number(g[2]) - Number(g[1]) : null,
  };
}

/** Elevation-band ranges from contours.json (to = null means "to the top"). */
function readBands(contoursPath: string): [number, number | null][] {
  const c = JSON.parse(fs.readFileSync(contoursPath, "utf8")) as { bands?: { from: number; to: number | null }[] };
  return (c.bands ?? []).map((b) => [b.from, b.to]);
}

function niceSpacing(m: number): number {
  return [250, 500, 1000, 2000, 5000, 10000].reduce((a, b) => (Math.abs(b - m) < Math.abs(a - m) ? b : a));
}

export function loadStudies(): StudyData[] {
  const ids = indexJson.studies;
  return ids.map((id, i) => {
    const m = manifests[`../../data/terrain/${id}.json`];
    if (!m) throw new Error(`Terrain study ${id} is listed in index.json but has no manifest.`);
    const c = m.composition;
    const { style, spacing } = readStyle(
      path.join(process.cwd(), "public", m.assets.staticArtwork),
      m.water.present,
    );
    const sigma = Number(m.processing.smoothing?.match(/sigma=([\d.]+)/)?.[1] ?? 1.5);
    const n = i + 1;
    const elev = c.markerElevation ?? null;
    const study: StudyData = {
      id,
      n,
      fig: `Fig. ${pad2(n)} / Terrain study`,
      caption: m.caption,
      label: `Figure ${pad2(n)}, terrain study: ${m.description} Real elevation data from the USGS 3D Elevation Program, drawn as contour lines.`,
      title: m.title,
      spot: elev === null ? "" : `${Math.round(elev)} m`,
      assets: { art: m.assets.staticArtwork, contours: m.assets.contours, elevation: m.assets.elevationGrid },
      cols: m.grid.cols,
      rows: m.grid.rows,
      cell: m.grid.cellSizeMeters,
      originX: m.grid.originX,
      originY: m.grid.originY,
      geo: [m.geo.a, m.geo.b, m.geo.c, m.geo.d, m.geo.e, m.geo.f],
      view: { ...c.viewport },
      rot: c.defaultRotation ?? 0,
      drift: [c.drift.dx, c.drift.dy],
      cycle: c.cycleSeconds,
      marker: [c.marker.x, c.marker.y],
      markerLabel: c.markerLabel ?? null,
      markerElevation: elev,
      interval: m.elevation.contourInterval,
      indexInterval: m.elevation.indexContourInterval,
      min: m.elevation.min,
      max: m.elevation.max,
      maxVE: m.elevation.maxExaggeration,
      water: m.water.present,
      sigma,
      gridSpacing: spacing ? niceSpacing(spacing * m.grid.cellSizeMeters) : 1000,
      style,
      bandRanges: [],
      mk: [0, 0],
    };
    study.mk = markerPercent(study).map((v) => Math.round(v * 100) / 100) as [number, number];
    study.bandRanges = readBands(path.join(process.cwd(), "public", m.assets.contours));
    return study;
  });
}
