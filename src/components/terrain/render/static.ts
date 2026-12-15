/**
 * Build-time writer of each study's static.svg (first paint, no-JS and reduced-motion artwork,
 * and the image Survey Studio embeds). Runs from the `terrain-render` integration whenever
 * `astro dev` or `astro build` starts, so the committed file always matches the treatment.
 */
import fs from "node:fs";
import path from "node:path";
import { renderSvg, type ContoursV2 } from "./svg.ts";
import { compose, type ManifestLike } from "./study.ts";
import { treatmentFor } from "./treatments.ts";

interface Manifest extends ManifestLike {
  assets: { staticArtwork: string; contours: string };
}

export function renderStatics(root: string): { id: string; bytes: number; changed: boolean }[] {
  const index = JSON.parse(fs.readFileSync(path.join(root, "src/data/terrain/index.json"), "utf8")) as { studies: string[] };
  return index.studies.map((id) => {
    const m = JSON.parse(fs.readFileSync(path.join(root, "src/data/terrain", `${id}.json`), "utf8")) as Manifest;
    const t = treatmentFor(id);
    const c = JSON.parse(fs.readFileSync(path.join(root, "public", m.assets.contours), "utf8")) as ContoursV2;
    const { view, gridSpacing } = compose(m, t);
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
      { clip: true },
    );
    const out = path.join(root, "public", m.assets.staticArtwork);
    const old = fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "";
    if (old !== svg) fs.writeFileSync(out, svg);
    return { id, bytes: svg.length, changed: old !== svg };
  });
}
