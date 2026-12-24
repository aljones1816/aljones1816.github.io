/**
 * Build-time loader for the Living Terrain studies.
 *
 * Reads the pipeline's manifests (src/data/terrain) and each study's treatment (render/), and
 * reduces them to the compact StudyData the client needs: the frame and drift come from the
 * treatment (a window into the real grid), everything geographic from the manifest. Nothing
 * here ships to the browser except the returned data.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import indexJson from "../../data/terrain/index.json";
import type { StudyData } from "./client/types";
import { markerPercent } from "./client/geom";
import { compose } from "./render/study";
import { treatmentFor } from "./render/treatments";
import { isCut } from "./render/cut/studies.ts";
import { resolvePalette } from "./render/terraced/palettes.ts";

interface Manifest {
  id: string;
  title: string;
  caption: string;
  description: string;
  timeZone: string;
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
    biome?: string | null;
    palette?: string | null;
  };
  assets: { staticArtwork: string; contours: string; elevationGrid: string; layers?: string };
  layers?: { factor: number; cols: number; rows: number };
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

/** A public terrain asset's URL with a content version (`?v=` + the start of its SHA-256).
 * The files keep their names across deploys and are cached (public/_headers), so a changed file
 * must get a new URL, or a returning visitor could pair a new manifest with old data. Runs at
 * build time, after the terrain-render integration has rewritten static.svg. */
function versioned(url: string): string {
  try {
    const buf = fs.readFileSync(path.join(process.cwd(), "public", url));
    return `${url}?v=${createHash("sha256").update(buf).digest("hex").slice(0, 10)}`;
  } catch {
    return url;
  }
}

export function loadStudies(): StudyData[] {
  const ids = indexJson.studies;
  return ids.map((id, i) => {
    const m = manifests[`../../data/terrain/${id}.json`];
    if (!m) throw new Error(`Terrain study ${id} is listed in index.json but has no manifest.`);
    const c = m.composition;
    const treatment = treatmentFor(id);
    const { view, drift, gridSpacing } = compose(m, treatment);
    const sigma = Number(m.processing.smoothing?.match(/sigma=([\d.]+)/)?.[1] ?? 1.5);
    const n = i + 1;
    const elev = c.markerElevation ?? null;
    // Fails the build on an unknown explicit palette id; a missing biome falls back to Modernist.
    resolvePalette({ biome: c.biome ?? null, paletteId: c.palette ?? null });
    const study: StudyData = {
      id,
      n,
      fig: `Fig. ${pad2(n)} / Terrain study`,
      caption: m.caption,
      label: `Figure ${pad2(n)}, terrain study: ${m.description} Real elevation data from the USGS 3D Elevation Program, printed in light and shadow.`,
      title: m.title,
      spot: elev === null ? "" : `${Math.round(elev)} m`,
      assets: { art: versioned(m.assets.staticArtwork), contours: versioned(m.assets.contours), elevation: versioned(m.assets.elevationGrid) },
      ...(isCut(id, m) ? { layers: { url: versioned(m.assets.layers!), factor: m.layers!.factor, cols: m.layers!.cols, rows: m.layers!.rows } } : {}),
      cols: m.grid.cols,
      rows: m.grid.rows,
      cell: m.grid.cellSizeMeters,
      originX: m.grid.originX,
      originY: m.grid.originY,
      geo: [m.geo.a, m.geo.b, m.geo.c, m.geo.d, m.geo.e, m.geo.f],
      view,
      rot: c.defaultRotation ?? 0,
      drift,
      cycle: c.cycleSeconds,
      marker: [c.marker.x, c.marker.y],
      markerLabel: c.markerLabel ?? null,
      markerElevation: elev,
      biome: c.biome ?? null,
      paletteId: c.palette ?? null,
      interval: m.elevation.contourInterval,
      indexInterval: m.elevation.indexContourInterval,
      min: m.elevation.min,
      max: m.elevation.max,
      maxVE: m.elevation.maxExaggeration,
      water: m.water.present,
      sigma,
      gridSpacing,
      mk: [0, 0],
      timeZone: m.timeZone,
      lonLat: [0, 0],
    };
    study.mk = markerPercent(study).map((v) => Math.round(v * 100) / 100) as [number, number];
    // Where the sky is computed for: the centre of the frame (lon = a + b·x + c·y, lat = d + e·x + f·y).
    const cx = view.x + view.w / 2;
    const cy = view.y + view.h / 2;
    const g = m.geo;
    study.lonLat = [+(g.a + g.b * cx + g.c * cy).toFixed(4), +(g.d + g.e * cx + g.f * cy).toFixed(4)];
    return study;
  });
}
