/**
 * Build-time writer of each study's static.svg (first paint, no-JS artwork, and the image Survey
 * Studio embeds). Runs from the `terrain-render` integration whenever `astro dev` or `astro
 * build` starts, so the committed file always matches the treatment.
 *
 * The build cannot know when the page will be seen, so the static plate is lit from directly
 * overhead (tone by steepness alone, no shadows): a deliberate, time-neutral first paint that
 * the browser holds back (with JS) until it has lit elevation.bin for the real sun or moon, and
 * shows only if that fails or is slow.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import zlib from "node:zlib";
import { renderSvg, type ContoursV2, type RenderOptions, type ShadeLayer } from "./svg.ts";
import { surface, tones } from "./shade.ts";
import { planPlate } from "./plate.ts";
import { inks, lattice, platePixels, STYLES, toneSampler, weights, type PlateRaster } from "./palette.ts";
import { compose, type ManifestLike } from "./study.ts";
import { isRaster, isTerraced, treatmentFor } from "./treatments.ts";
import { TERRACED_INKS, terracedSpec, terracedYc } from "./terraced/studies.ts";
import { geometry, image, lighting } from "./terraced/plate.ts";
import { decodeLayers, type LayersMeta } from "./cut/data.ts";
import { draw, sheets } from "./cut/plate.ts";
import { CUT, cutView, isCut } from "./cut/studies.ts";
import { resolvePalette } from "./terraced/palettes.ts";

/** First-paint image: pixels per grid cell and WebP quality. The plate is smooth tone, which
 * WebP holds well at a modest quality; the live plate replaces it within a second or two. */
const STATIC_SCALE = 2;
const STATIC_QUALITY = 64;
/** Cut paper is all edges: a little more of both. */
const CUT_SCALE = 3;
const CUT_QUALITY = 74;

type Sharp = (input: Buffer, o: { raw: { width: number; height: number; channels: 4 } }) => {
  removeAlpha(): { webp(o: { quality: number; effort?: number }): { toBuffer(): Promise<Buffer> } };
};

/** WebP via sharp (Astro's image dependency) when present, else a PNG written here. */
async function encode(px: PlateRaster, quality = STATIC_QUALITY): Promise<string> {
  try {
    const sharp = createRequire(import.meta.url)("sharp") as Sharp;
    const buf = await sharp(Buffer.from(px.rgba.buffer, px.rgba.byteOffset, px.rgba.byteLength), {
      raw: { width: px.w, height: px.h, channels: 4 },
    })
      .removeAlpha()
      .webp({ quality, effort: 6 })
      .toBuffer();
    return "data:image/webp;base64," + buf.toString("base64");
  } catch {
    return "data:image/png;base64," + png(px).toString("base64");
  }
}

function png(px: PlateRaster): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const v of b) c = crcTable[(c ^ v) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const raw = Buffer.alloc((px.w * 3 + 1) * px.h);
  for (let y = 0; y < px.h; y++)
    for (let x = 0; x < px.w; x++)
      for (let ch = 0; ch < 3; ch++) raw[y * (px.w * 3 + 1) + 1 + x * 3 + ch] = px.rgba[(y * px.w + x) * 4 + ch];
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(px.w, 0);
  ihdr.writeUInt32BE(px.h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

interface Manifest extends ManifestLike {
  assets: { staticArtwork: string; contours: string; elevationGrid: string; layers?: string };
  layers?: LayersMeta;
}

export async function renderStatics(root: string): Promise<{ id: string; bytes: number; changed: boolean }[]> {
  const index = JSON.parse(fs.readFileSync(path.join(root, "src/data/terrain/index.json"), "utf8")) as { studies: string[] };
  return Promise.all(
    index.studies.map(async (id) => {
      const m = JSON.parse(fs.readFileSync(path.join(root, "src/data/terrain", `${id}.json`), "utf8")) as Manifest;
      const t = treatmentFor(id);
      const c = JSON.parse(fs.readFileSync(path.join(root, "public", m.assets.contours), "utf8")) as ContoursV2;
      const { view, gridSpacing } = compose(m, t);
      const buf = fs.readFileSync(path.join(root, "public", m.assets.elevationGrid));
      const data = new Int16Array(m.grid.cols * m.grid.rows);
      for (let i = 0; i < data.length; i++) data[i] = buf.readInt16LE(i * 2);
      const grid = { cols: m.grid.cols, rows: m.grid.rows, data };
      let opts: RenderOptions;
      if (isTerraced(t.preset) && isCut(id, m)) {
        // Cut paper in plain daylight, with only its faint resting shadow: no hour is claimed.
        const d = decodeLayers(fs.readFileSync(path.join(root, "public", m.assets.layers!)), m.layers!);
        const img = draw(sheets(d, CUT[id], CUT_SCALE, cutView(view, [0, 0], m.grid, 14)), CUT[id], null);
        const px: PlateRaster = { rgba: img.rgba, w: img.w, h: img.h, x: 0, y: 0, gw: 0, gh: 0 };
        opts = { inks: TERRACED_INKS, raster: { href: await encode(px, CUT_QUALITY), ...img.place }, terraced: {} };
      } else if (isTerraced(t.preset)) {
        // Used only when DEFAULT_PRESET is "terraced". The build cannot know the hour: no cast
        // shadow, walls at their permanent (sculptural) contrast. The oblique image of the frame's
        // columns (plus the margin) over every ground row, so the frame is filled whatever the
        // camera lifts into it; placed in grid units like the live plate's.
        const spec = terracedSpec(id);
        const geo = geometry(data, m.grid.cols, m.grid.rows, spec);
        const art = m.composition as { biome?: string | null; palette?: string | null };
        const L = lighting(geo, resolvePalette({ biome: art.biome ?? null, paletteId: art.palette ?? null }), null);
        const mg = Math.max(view.w, view.h) * 0.04 + 2;
        const x0 = Math.max(0, Math.floor(view.x - mg));
        const x1 = Math.min(m.grid.cols, Math.ceil(view.x + view.w + mg));
        const img = image(geo, L, { scale: STATIC_SCALE, view: { x: x0, y: 0, w: x1 - x0, h: m.grid.rows }, yc: terracedYc(id, view) });
        const px: PlateRaster = { rgba: img.rgba, w: img.w, h: img.h, x: 0, y: 0, gw: 0, gh: 0 };
        opts = { inks: TERRACED_INKS, raster: { href: await encode(px), ...img.place }, terraced: {} };
      } else if (isRaster(t.preset)) {
        // Time-neutral first paint: light from overhead, tone by steepness alone, clipped to the
        // frame (plus the same margin as the vector clip).
        const style = STYLES[t.preset];
        const L = lattice(surface(grid, t.light.sigma * style.sigma), m.grid.cellSizeMeters, t.light.ve);
        const mg = Math.max(view.w, view.h) * 0.04 + 2;
        const crop = { x: view.x - mg, y: view.y - mg, w: view.w + 2 * mg, h: view.h + 2 * mg };
        const { raster: px, tone, cols, rows } = platePixels(L, null, style, t.light.ve, { scale: STATIC_SCALE, crop });
        opts = {
          raster: { href: await encode(px), x: px.x, y: px.y, w: px.gw, h: px.gh },
          inks: inks(style, weights(null)),
          toneAt: toneSampler(tone, cols, rows),
        };
      } else {
        const shade: ShadeLayer[] = [];
        for (const job of planPlate(t, null).jobs) {
          const surf = surface(grid, job.sigma);
          tones(surf, m.grid.cellSizeMeters, job.light, job.steps).forEach((d, i) => shade.push({ d, ...job.paint[i] }));
        }
        opts = { shade };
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
        { clip: true, ...opts },
      );
      const out = path.join(root, "public", m.assets.staticArtwork);
      const old = fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "";
      if (old !== svg) fs.writeFileSync(out, svg);
      return { id, bytes: svg.length, changed: old !== svg };
    }),
  );
}
