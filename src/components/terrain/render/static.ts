/**
 * Build-time writer of each study's static.svg (first paint, no-JS artwork, and the image Survey
 * Studio embeds). Runs from the `terrain-render` integration whenever `astro dev` or `astro
 * build` starts, so the committed file always matches the treatment.
 *
 * The build cannot know when the page will be seen, so the static plate is lit from directly
 * overhead (tone by steepness alone, no shadows): a deliberate, time-neutral first paint that
 * the browser crossfades to the real sun or moon once it has lit elevation.bin.
 */
import fs from "node:fs";
import path from "node:path";
import { renderSvg, type ContoursV2, type ShadeLayer } from "./svg.ts";
import { surface, tones } from "./shade.ts";
import { planPlate } from "./plate.ts";
import { compose, type ManifestLike } from "./study.ts";
import { treatmentFor } from "./treatments.ts";

interface Manifest extends ManifestLike {
  assets: { staticArtwork: string; contours: string; elevationGrid: string };
}

export function renderStatics(root: string): { id: string; bytes: number; changed: boolean }[] {
  const index = JSON.parse(fs.readFileSync(path.join(root, "src/data/terrain/index.json"), "utf8")) as { studies: string[] };
  return index.studies.map((id) => {
    const m = JSON.parse(fs.readFileSync(path.join(root, "src/data/terrain", `${id}.json`), "utf8")) as Manifest;
    const t = treatmentFor(id);
    const c = JSON.parse(fs.readFileSync(path.join(root, "public", m.assets.contours), "utf8")) as ContoursV2;
    const { view, gridSpacing } = compose(m, t);
    const buf = fs.readFileSync(path.join(root, "public", m.assets.elevationGrid));
    const data = new Int16Array(m.grid.cols * m.grid.rows);
    for (let i = 0; i < data.length; i++) data[i] = buf.readInt16LE(i * 2);
    const shade: ShadeLayer[] = [];
    for (const job of planPlate(t, null).jobs) {
      const surf = surface({ cols: m.grid.cols, rows: m.grid.rows, data }, job.sigma);
      tones(surf, m.grid.cellSizeMeters, job.light, job.steps).forEach((d, i) => shade.push({ d, ...job.paint[i] }));
    }
    const svg = renderSvg(
      c,
      {
        id,
        cols: m.grid.cols,
        rows: m.grid.rows,
        interval: m.elevation.contourInterval,
        indexInterval: m.elevation.indexContourInterval,
        view,
        rot: m.composition.defaultRotation,
        originX: m.grid.originX,
        originY: m.grid.originY,
        cell: m.grid.cellSizeMeters,
        gridSpacing,
      },
      t,
      { clip: true, shade },
    );
    const out = path.join(root, "public", m.assets.staticArtwork);
    const old = fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "";
    if (old !== svg) fs.writeFileSync(out, svg);
    return { id, bytes: svg.length, changed: old !== svg };
  });
}
