/**
 * Lights a study's elevation grid off the main thread. Two kinds of job:
 *  - tones (the "aquatint" treatment): illumination with cast shadows, posterised and traced
 *    into tone rings (render/shade.ts);
 *  - raster (the continuous treatments): the per-cell light field printed through the active
 *    ramp (render/palette.ts), encoded here to an image data URL when the browser can
 *    (OffscreenCanvas; WebP, or JPEG where WebP cannot be encoded), else returned as pixels for
 *    the page to encode.
 * The grid arrives once per study and stays here, with its smoothed surfaces and normals.
 * A raster job may also ask for the finished plate markup (render/svg.ts, the same renderer the
 * page would run), so the main thread only parses and inserts it: the contours are fetched,
 * parsed and inked here, never on the main thread. The sun slider (./slider.ts) asks for the
 * same plate at other times of the day, lean and at a lower scale, one keyframe per request.
 * A terraced job (render/terraced/) builds the study's shelves once per spec, then per request
 * lights them (cast shadow from the real sun or moon, palette grade), draws the oblique plate
 * (and, once Explore has been used, the plan view) and returns the finished markup.
 */
import { surface, tones, type Light, type Surface, type ToneStep } from "../render/shade";
import { inks, lattice, platePixels, styleFor, toneSampler, weights, type DaylightName, type Lattice, type StyleName } from "../render/palette";
import { renderSvg, type ContoursV2, type RenderStudy } from "../render/svg";
import { treatmentFor } from "../render/treatments";
import { localClock, type Sky } from "../render/sun";
import { geometry, image, lighting, specKey, type Geometry } from "../render/terraced/plate";
import { TERRACED_INKS } from "../render/terraced/studies";
import { draw, sheets, type Sheets } from "../render/cut/plate";
import { CUT } from "../render/cut/studies";
import type { LayersMeta } from "../render/cut/data";
import { loadLayers } from "./layers";
import type { ResolvedPalette } from "../render/terraced/palettes";
import type { Placement, TerraceImage, TerraceSpec } from "../render/terraced/types";

/** The terraced relief (render/terraced/): geometry cached per study and spec, lit per request. */
export interface TerracedJob {
  sky: Sky | null;
  spec: TerraceSpec;
  palette: ResolvedPalette;
  /** Pixels per grid unit of the oblique image (matched to the device by the page). */
  scale: number;
  /** Ground the oblique image covers (plate.ts obliqueView: the frame over its drift); the
   * whole grid if unset. */
  view?: Placement;
  /** Ground row fixed under the tilt (render/terraced/studies.ts terracedYc). */
  yc: number;
  /** Also draw the plan view (tilt 0) for Explore, at this many pixels per grid unit. */
  plan?: number;
  /** Draw the study as cut paper (render/cut/) from this layers.bin instead: no elevation grid
   * is needed. The oblique image is then a crop of the same view from above. */
  cut?: { url: string; meta: LayersMeta };
  /** Draw only the plan view (Explore was entered on a plate that has its oblique image). */
  planOnly?: boolean;
}

/** A terraced image, encoded (href) or raw (rgba) where this worker cannot encode. */
export interface TerracedImage {
  href?: string;
  rgba?: Uint8ClampedArray;
  w: number;
  h: number;
  place: Placement;
}

export interface RasterJob {
  sky: Sky | null;
  style: StyleName;
  /** Midday colour study variant (render/ramp.ts styleFor); unset for the shipping ramp. */
  daylight?: DaylightName | null;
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
  terraced?: TerracedJob;
  /** Format a local clock time here instead ("HH:MM" at `at` ms in `tz`): the first time
   * format loads the time-zone data, ~45 ms that should not land on the main thread. */
  clock?: { at: number; tz: string };
  /** With a raster job: also render the live plate's SVG markup here. `lean`: without the
   * Explore-only layers (survey grid, hairline contours), for the sun slider's keyframes. */
  svg?: { contours: string; study: RenderStudy; lean?: boolean };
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
  /** The live plate's markup, when the request asked for it and the image could be encoded. */
  svg?: string;
  /** Terraced, when the markup could not be finished here: the oblique image, then the plan. */
  images?: TerracedImage[];
  /** Terraced: stage timings (ms), for diagnostics. */
  timing?: Record<string, number>;
  /** Clock request: the formatted local time. */
  time?: string;
  ms?: number;
  error?: string;
}

const grids = new Map<string, { cols: number; rows: number; data: Int16Array }>();
const surfaces = new Map<string, Surface>();
const lattices = new Map<string, Lattice>();
const terraces = new Map<string, Geometry>();
/** Cut paper: sheets by study, scale and ground (the resting plate's, the slider's, Explore's). */
const cuts = new Map<string, Sheets>();
const contours = new Map<string, Promise<ContoursV2>>();

function loadContours(url: string): Promise<ContoursV2> {
  let p = contours.get(url);
  if (!p) {
    p = fetch(url).then((r) => {
      if (!r.ok) throw new Error(`contours ${r.status}`);
      return r.json() as Promise<ContoursV2>;
    });
    p.catch(() => contours.delete(url));
    contours.set(url, p);
  }
  return p;
}

/** Derived surfaces and lattices (several MB per study) are kept for the two most recent
 * studies only; the grids themselves (~230 KB) stay, so a study never needs re-sending. */
const KEEP = 2;
const recent: string[] = [];
function touch(id: string) {
  const i = recent.indexOf(id);
  if (i >= 0) recent.splice(i, 1);
  recent.unshift(id);
  const keep = new Set(recent.slice(0, KEEP));
  recent.length = Math.min(recent.length, KEEP);
  for (const m of [surfaces, lattices, terraces, cuts] as Map<string, unknown>[]) for (const k of m.keys()) if (!keep.has(k.slice(0, k.indexOf(":")))) m.delete(k);
}

function surf(id: string, g: { cols: number; rows: number; data: Int16Array }, sigma: number) {
  const key = `${id}:${sigma}`;
  let s = surfaces.get(key);
  if (!s) surfaces.set(key, (s = surface(g, sigma)));
  return s;
}

/** Encode pixels as an image data URL inside the worker (WebP where supported, else JPEG). */
async function encode(rgba: Uint8ClampedArray, w: number, h: number, clear = false): Promise<string | null> {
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
    let blob = await c.convertToBlob({ type: "image/webp", quality: 0.9 });
    // Browsers that cannot encode WebP (Safari) silently return PNG, ~10× larger as a data URL
    // and re-parsed with the plate every two minutes. The plate is opaque, so JPEG at the same
    // quality is the compact equivalent there.
    // Cut paper has clear water, which JPEG cannot hold; its flat sheets are small as PNG.
    if (blob.type !== "image/webp" && !clear) blob = await c.convertToBlob({ type: "image/jpeg", quality: 0.9 });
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
    if (r.clock) return post({ seq: r.seq, time: localClock(new Date(r.clock.at), r.clock.tz) });
    if (r.data) grids.set(r.id, { cols: r.cols, rows: r.rows, data: r.data });
    const g = grids.get(r.id);
    if (!g && !r.terraced?.cut) throw new Error("no elevation for " + r.id);
    touch(r.id);
    if (r.terraced) {
      const j = r.terraced;
      const c = r.svg ? loadContours(r.svg.contours) : null;
      const timing: Record<string, number> = {};
      let t = performance.now();
      const lap = (k: string) => {
        const n = performance.now();
        timing[k] = Math.round((n - t) * 10) / 10;
        t = n;
      };
      const whole = { x: 0, y: 0, w: r.cols, h: r.rows };
      const views: TerraceImage[] = [];
      if (j.cut) {
        const d = await loadLayers(j.cut.url, j.cut.meta);
        lap("layers");
        const spec = CUT[r.id];
        const cut = (scale: number, view: Placement, name: string) => {
          const k = `${r.id}:${name}`; // one per use: a new scale replaces the old
          let s = cuts.get(k);
          if (!s || s.scale !== scale) {
            cuts.set(k, (s = sheets(d, spec, scale, view, name === "plan")));
            lap("sheets");
          }
          views.push(draw(s, spec, j.sky));
          lap(name);
        };
        if (!j.planOnly) cut(j.scale, j.view ?? whole, r.svg?.lean ? "keyframe" : "rest");
        if (j.plan) cut(j.plan, whole, "plan");
      } else {
        const gk = `${r.id}:${specKey(j.spec)}`;
        let geo = terraces.get(gk);
        if (!geo) {
          terraces.set(gk, (geo = geometry(g!.data, g!.cols, g!.rows, j.spec)));
          lap("geometry");
        }
        const L = lighting(geo, j.palette, j.sky);
        lap("shadow");
        if (!j.planOnly) {
          views.push(image(geo, L, { scale: j.scale, view: j.view ?? whole, yc: j.yc }));
          lap("oblique");
        }
        if (j.plan) {
          views.push(image(geo, L, { scale: j.plan, view: whole, yc: j.yc, tilt: 0 }));
          lap("plan");
        }
      }
      const hrefs: (string | null)[] = [];
      for (const v of views) hrefs.push(await encode(v.rgba, v.w, v.h, !!j.cut));
      lap("encode");
      if (!j.planOnly && hrefs.every(Boolean) && r.svg && c) {
        try {
          const [ob, pl] = views;
          const svg = renderSvg(await c, r.svg.study, treatmentFor(r.id, "terraced"), {
            grid: !r.svg.lean,
            secondaries: !r.svg.lean,
            primaries: !r.svg.lean,
            inks: TERRACED_INKS,
            raster: { href: hrefs[0]!, ...ob.place },
            terraced: { plan: pl ? { href: hrefs[1]!, ...pl.place } : undefined },
          });
          lap("svg");
          post({ seq: r.seq, svg, ms: performance.now() - t0, timing });
          return;
        } catch {
          /* contours unavailable here: hand back the images */
        }
      }
      const images: TerracedImage[] = views.map((v, i) =>
        hrefs[i] ? { href: hrefs[i]!, w: v.w, h: v.h, place: v.place } : { rgba: v.rgba, w: v.w, h: v.h, place: v.place },
      );
      post(
        { seq: r.seq, images, ms: performance.now() - t0, timing },
        images.flatMap((im) => (im.rgba ? [im.rgba.buffer] : [])),
      );
      return;
    }
    if (r.raster) {
      const j = r.raster;
      const c = r.svg ? loadContours(r.svg.contours) : null; // in flight while the plate is lit
      const lk = `${r.id}:${j.sigma}:${j.ve}`;
      let L = lattices.get(lk);
      if (!L) lattices.set(lk, (L = lattice(surf(r.id, g!, j.sigma), r.cell, j.ve)));
      const st = styleFor(j.style, j.daylight);
      const { raster: px, tone } = platePixels(L, j.sky, st, j.ve, { scale: j.scale });
      const href = await encode(px.rgba, px.w, px.h);
      if (href && r.svg && c) {
        try {
          // Exactly the options the page's own build() would pass (live.ts).
          const svg = renderSvg(await c, r.svg.study, treatmentFor(r.id, j.style), {
            grid: !r.svg.lean,
            secondaries: !r.svg.lean,
            primaries: !r.svg.lean,
            inks: inks(st, weights(j.sky)),
            toneAt: toneSampler(tone, r.cols, r.rows),
            raster: { href, x: 0, y: 0, w: r.cols, h: r.rows },
          });
          post({ seq: r.seq, svg, ms: performance.now() - t0 });
          return;
        } catch {
          /* contours unavailable here: hand back the image, the page draws the plate */
        }
      }
      if (href) post({ seq: r.seq, href, w: px.w, h: px.h, tone, ms: performance.now() - t0 }, [tone.buffer]);
      else post({ seq: r.seq, rgba: px.rgba, w: px.w, h: px.h, tone, ms: performance.now() - t0 }, [px.rgba.buffer, tone.buffer]);
      return;
    }
    const paths = r.jobs.map((job) => tones(surf(r.id, g!, job.sigma), r.cell, job.light, job.steps));
    post({ seq: r.seq, paths, ms: performance.now() - t0 });
  } catch (e) {
    post({ seq: r.seq, error: String(e) });
  }
};
