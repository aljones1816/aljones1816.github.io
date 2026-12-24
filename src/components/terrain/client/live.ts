/**
 * The live plate (lazy chunk): the study drawn by the very same renderer and treatment that
 * wrote the build-time static.svg (../render/), but lit by the real sun or moon over the place
 * at this moment. The light is computed from elevation.bin in a Web Worker (./sun-worker.ts):
 * for the continuous treatments an image of the light printed through the sky's tonal ramp
 * (../render/palette.ts), placed under the vector water and contours; for "aquatint" traced tone
 * rings. It fades up from the paper on first paint (the time-neutral static plate is held back
 * unless lighting fails or is slow), then is recomputed every two
 * minutes as the sky moves; dusk and night are part of the same continuous palette. The
 * drawing covers the whole processing grid, so the composition can drift and Explore can pan
 * and zoom across real terrain; hairlines and the survey grid are drawn too, hidden until
 * Explore. (The terraced relief's oblique image covers the frame over its drift, at the
 * device's own resolution; its plan view, drawn on entering Explore, the whole grid.)
 */
import type { Layer } from "./layer";
import type { StudyData } from "./types";
import { gridToView, type Camera } from "./geom";
import { loadElevation } from "./elevation";
import { lightState, now } from "./light-state";
import { renderSvg, type ContoursV2, type RenderOptions, type RenderStudy, type ShadeLayer } from "../render/svg";
import { isRaster, isTerraced, treatmentFor, type RasterPreset } from "../render/treatments";
import { TERRACED_INKS, obliqueView, terracedSpec, terracedYc } from "../render/terraced/studies";
import { resolvePalette } from "../render/terraced/palettes";
import { TIERS, TILT_DEG, type TerraceImage } from "../render/terraced/types";
import { CUT, cutView } from "../render/cut/studies";
import { planPlate, type ToneJob } from "../render/plate";
import { inks, styleFor, toneSampler, weights } from "../render/ramp";
import { localClock, skyAt, skyCaptionAt, skyPhrase, type Sky } from "../render/sun";
import type { RasterJob, TerracedJob, ToneRequest, ToneResponse } from "./sun-worker";

export type Contours = ContoursV2;

const UPDATE_MS = 120_000;
const FADE_MS = 1200;

const cache = new Map<string, Promise<Contours>>();

export function loadContours(s: StudyData): Promise<Contours> {
  let p = cache.get(s.id);
  if (!p) {
    p = fetch(s.assets.contours).then((r) => {
      if (!r.ok) throw new Error(`contours ${r.status}`);
      return r.json() as Promise<Contours>;
    });
    p.catch(() => cache.delete(s.id));
    cache.set(s.id, p);
  }
  return p;
}

// ── Sky ───────────────────────────────────────────────────────────────────

export function skyFor(s: StudyData, at: Date = now()): Sky {
  return skyAt(at, s.lonLat[1], s.lonLat[0]);
}

let captionSeq = 0;

/** The caption line under the plate: the sun's (or moon's) real position and local time. The
 * time is formatted in the worker (the first format in a zone loads the browser's time-zone
 * data, ~45 ms that should stay off the main thread); here only without a worker. A later call
 * always wins. */
export function showSky(fig: HTMLElement, s: StudyData, sky: Sky = skyFor(s)) {
  // The sun slider owns the line while it is in use; it calls this again when it lets go.
  if (lightState.scrub) return;
  const el = fig.querySelector<HTMLElement>('[data-t="sky"]');
  if (!el) return;
  const mine = ++captionSeq;
  const desc = fig.querySelector<HTMLElement>('[data-t="sky-desc"]');
  const set = (time: string) => {
    if (mine !== captionSeq) return;
    el.textContent = skyCaptionAt(sky, time);
    el.classList.add("is-set");
    // Read with the figure (aria-describedby), never announced: no live region.
    if (desc) desc.textContent = skyPhrase(sky, time);
  };
  // Save-Data: no worker download just for the clock; format it here.
  (saveData() ? Promise.reject(new Error("save-data")) : clockInWorker(sky.at, s.timeZone))
    .then(set)
    .catch(() => set(localClock(sky.at, s.timeZone)));
}

function clockInWorker(at: Date, tz: string): Promise<string> {
  const w = getWorker();
  if (!w) return Promise.reject(new Error("no worker"));
  return new Promise<string>((ok, fail) => {
    const r: ToneRequest = { seq: ++seq, id: "", cols: 0, rows: 0, cell: 0, jobs: [], clock: { at: at.getTime(), tz } };
    pending.set(r.seq, { ok: (m) => (m.time ? ok(m.time) : fail(new Error("no time"))), fail });
    w.postMessage(r);
  });
}

// ── Light (worker) ────────────────────────────────────────────────────────

const saveData = () => !!(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;

let worker: Worker | null | undefined;
let seq = 0;
const pending = new Map<number, { ok: (r: ToneResponse) => void; fail: (e: unknown) => void }>();
const sent = new Set<string>();

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    worker = new Worker(new URL("./sun-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (ev: MessageEvent<ToneResponse>) => {
      const p = pending.get(ev.data.seq);
      pending.delete(ev.data.seq);
      if (ev.data.error) p?.fail(new Error(ev.data.error));
      else p?.ok(ev.data);
    };
    worker.onerror = (e) => {
      e.preventDefault();
      worker?.terminate();
      worker = null; // fall back to the main thread from now on
      sent.clear();
      for (const p of pending.values()) p.fail(new Error("worker failed"));
      pending.clear();
    };
  } catch {
    worker = null;
  }
  return worker;
}

/** One request to the worker (the elevation grid goes with the first one for a study). */
async function ask(s: StudyData, job: Pick<ToneRequest, "jobs" | "raster" | "terraced" | "svg">): Promise<ToneResponse> {
  // Cut paper is drawn from its own file, which the worker fetches itself.
  const e = job.terraced?.cut ? null : await loadElevation(s);
  const w = getWorker();
  if (!w) throw new Error("no worker");
  return new Promise<ToneResponse>((ok, fail) => {
    const r: ToneRequest = { seq: ++seq, id: s.id, cols: s.cols, rows: s.rows, cell: s.cell, ...job };
    if (e && !sent.has(s.id)) r.data = e.data.slice(); // a copy: Explore keeps reading its own
    pending.set(r.seq, { ok, fail });
    w.postMessage(r);
    if (e) sent.add(s.id);
  });
}

/** Trace the tone plates of a plan (in the worker, or on the main thread if it is unavailable). */
async function traceJobs(s: StudyData, jobs: ToneJob[]): Promise<{ paths: string[][]; ms: number }> {
  try {
    const r = await ask(s, { jobs: jobs.map(({ light, sigma, steps }) => ({ light, sigma, steps })) });
    return { paths: r.paths!, ms: r.ms ?? 0 };
  } catch {
    /* fall through to the main thread */
  }
  const e = await loadElevation(s);
  const t0 = performance.now();
  const { surface, tones } = await import("../render/shade");
  const paths = jobs.map((j) => tones(surface({ cols: s.cols, rows: s.rows, data: e.data }, j.sigma), s.cell, j.light, j.steps));
  return { paths, ms: performance.now() - t0 };
}

function encodeHere(rgba: Uint8ClampedArray, w: number, h: number, clear = false): string {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d")!;
  const img = ctx.createImageData(w, h);
  img.data.set(rgba);
  ctx.putImageData(img, 0, 0);
  const webp = c.toDataURL("image/webp", 0.9);
  // Where WebP cannot be encoded the browser returns PNG: kept for cut paper, whose water is
  // clear; the other plates are opaque, so use JPEG.
  return clear || webp.startsWith("data:image/webp") ? webp : c.toDataURL("image/jpeg", 0.9);
}

/** Pixels per grid cell of the lit image: three times the grid, so the browser's own smoothing never
 * shows cells, even on a large plate. */
const SCALE = 3;

/** The continuous plate for this sky: from the worker, normally the finished SVG markup (so the
 * main thread only parses and inserts it); else its image and tone grid (worker, else main
 * thread) for the page to draw. */
async function rasterFor(
  s: StudyData,
  preset: RasterPreset,
  sky: Sky,
): Promise<{ markup: string; ms: number } | { href: string; tone: Uint8Array; ms: number }> {
  const t = treatmentFor(s.id, preset);
  const style = styleFor(preset, lightState.daylight);
  const job: RasterJob = { sky, style: preset, daylight: lightState.daylight, ve: t.light.ve, sigma: t.light.sigma * style.sigma, scale: SCALE };
  try {
    const svg = { contours: new URL(s.assets.contours, location.href).href, study: renderStudy(s) };
    const r = await ask(s, { jobs: [], raster: job, svg });
    if (r.svg) return { markup: r.svg, ms: r.ms ?? 0 };
    if (r.href && r.tone) return { href: r.href, tone: r.tone, ms: r.ms ?? 0 };
    if (r.rgba && r.tone) return { href: encodeHere(r.rgba, r.w!, r.h!), tone: r.tone, ms: r.ms ?? 0 };
  } catch {
    /* fall through to the main thread */
  }
  const e = await loadElevation(s);
  const t0 = performance.now();
  const { surface } = await import("../render/shade");
  const { lattice, platePixels } = await import("../render/palette");
  const L = lattice(surface({ cols: s.cols, rows: s.rows, data: e.data }, job.sigma), s.cell, job.ve);
  const { raster: px, tone } = platePixels(L, sky, style, job.ve, { scale: SCALE });
  return { href: encodeHere(px.rgba, px.w, px.h), tone, ms: performance.now() - t0 };
}

// ── Terraced relief ───────────────────────────────────────────────────────

/** Explore has been entered: from then on terraced plates carry their plan view too (drawn
 * lazily, so the resting plate never pays for it). */
let planWanted = false;
/** Image budgets (pixels): the oblique image covers the frame over its drift, the plan view the
 * whole grid (Explore pans and zooms across it). */
const OBLIQUE_MAX_PX = 4.5e6;
const PLAN_MAX_PX = 4.5e6;
/** Cut paper draws in a third of the time and its edges reward the pixels. */
const CUT_MAX_PX = 9e6;
/** Device-matched scales are rounded up to this step, so a resize rarely changes them. */
const SCALE_STEP = 0.5;
const SCALE_MIN = 2;
/** The scale each layer's terraced plate was last drawn at (a resize redraws when it changes). */
const drawnScale = new WeakMap<Layer, number>();

/** Image pixels per grid unit for the plate as the device draws it: the stage is the study's
 * frame (view.w grid units across, overhanging the plate where it is cropped to fit), so one
 * grid unit spans stage width × devicePixelRatio / view.w device pixels. Rounded up to
 * SCALE_STEP; held to `budget` pixels over `area` grid units². */
function deviceScale(layer: Layer, area: number, budget: number): number {
  const s = layer.study;
  const css = layer.stage.offsetWidth;
  const want = css > 0 ? (css * (devicePixelRatio || 1)) / s.view.w : SCALE;
  const up = Math.ceil(want / SCALE_STEP - 1e-6) * SCALE_STEP;
  const cap = Math.floor(Math.sqrt(budget / area) / SCALE_STEP) * SCALE_STEP;
  return Math.max(SCALE_MIN, Math.min(up, cap));
}

/** The oblique crop and both scales for a layer's terraced plates. */
function terracedScales(layer: Layer): { scale: number; plan: number } {
  const s = layer.study;
  if (s.layers) {
    const v = cutView(s.view, s.drift, s);
    return { scale: deviceScale(layer, v.w * v.h, CUT_MAX_PX), plan: deviceScale(layer, s.cols * s.rows, CUT_MAX_PX) };
  }
  const spec = terracedSpec(s.id);
  const v = obliqueView(spec, terracedYc(s.id, s.view), s.view, s.drift, s);
  const t = (TILT_DEG * Math.PI) / 180;
  const area = v.w * (v.h * Math.cos(t) + (TIERS - 1) * spec.step * Math.sin(t)); // the image, grid units²
  return { scale: deviceScale(layer, area, OBLIQUE_MAX_PX), plan: deviceScale(layer, s.cols * s.rows, PLAN_MAX_PX) };
}

function terracedJob(s: StudyData, sky: Sky, scale: number, plan: number | undefined): TerracedJob {
  const spec = terracedSpec(s.id);
  const yc = terracedYc(s.id, s.view);
  return {
    sky,
    spec,
    palette: resolvePalette({ biome: s.biome, paletteId: s.paletteId }),
    scale,
    view: s.layers ? cutView(s.view, s.drift, s) : obliqueView(spec, yc, s.view, s.drift, s),
    yc,
    plan,
    cut: s.layers && { url: new URL(s.layers.url, location.href).href, meta: s.layers },
  };
}

/** Without a worker: the images a terraced job asks for, drawn on this thread. */
async function drawHere(s: StudyData, job: TerracedJob): Promise<TerraceImage[]> {
  const whole = { x: 0, y: 0, w: s.cols, h: s.rows };
  if (job.cut) {
    const [{ loadLayers }, { draw, sheets }] = await Promise.all([import("./layers"), import("../render/cut/plate")]);
    const d = await loadLayers(job.cut.url, job.cut.meta);
    const one = (scale: number, view: typeof whole, all: boolean) => draw(sheets(d, CUT[s.id], scale, view, all), CUT[s.id], job.sky);
    return [...(job.planOnly ? [] : [one(job.scale, job.view ?? whole, false)]), ...(job.plan ? [one(job.plan, whole, true)] : [])];
  }
  const e = await loadElevation(s);
  const { geometry, image, lighting } = await import("../render/terraced/plate");
  const geo = geometry(e.data, s.cols, s.rows, job.spec);
  const L = lighting(geo, job.palette, job.sky);
  const views = job.planOnly ? [] : [image(geo, L, { scale: job.scale, view: job.view ?? whole, yc: job.yc })];
  if (job.plan) views.push(image(geo, L, { scale: job.plan, view: whole, yc: job.yc, tilt: 0 }));
  return views;
}

/** The terraced plate for this sky: the finished markup from the worker, else its images
 * (worker, else drawn here) for the page to place. */
async function terracedFor(
  s: StudyData,
  sky: Sky,
  scale: number,
  lean: boolean,
  plan?: number,
): Promise<{ markup?: string; opts?: RenderOptions; ms: number; timing?: Record<string, number> }> {
  const job = terracedJob(s, sky, scale, planWanted && !lean ? (plan ?? scale) : undefined);
  const opts = (imgs: { href: string; place: { x: number; y: number; w: number; h: number } }[]): RenderOptions => ({
    inks: TERRACED_INKS,
    raster: { href: imgs[0].href, ...imgs[0].place },
    terraced: { plan: imgs[1] ? { href: imgs[1].href, ...imgs[1].place } : undefined },
  });
  try {
    const svg = { contours: new URL(s.assets.contours, location.href).href, study: renderStudy(s), lean };
    const r = await ask(s, { jobs: [], terraced: job, svg });
    if (r.svg) return { markup: r.svg, ms: r.ms ?? 0, timing: r.timing };
    if (r.images) {
      const imgs = r.images.map((im) => ({ href: im.href ?? encodeHere(im.rgba!, im.w, im.h, !!s.layers), place: im.place }));
      return { opts: opts(imgs), ms: r.ms ?? 0, timing: r.timing };
    }
  } catch {
    /* fall through to the main thread */
  }
  if (lean) return { ms: 0 }; // keyframes are never drawn on the main thread
  const t0 = performance.now();
  const imgs = (await drawHere(s, job)).map((v) => ({ href: encodeHere(v.rgba, v.w, v.h, !!s.layers), place: v.place }));
  return { opts: opts(imgs), ms: performance.now() - t0 };
}

/** The plan view alone (tilt 0, whole grid) for this sky: worker, else drawn here. */
async function planImage(s: StudyData, sky: Sky, scale: number): Promise<{ href: string; place: { x: number; y: number; w: number; h: number }; timing?: Record<string, number> }> {
  const job: TerracedJob = { ...terracedJob(s, sky, scale, scale), planOnly: true };
  try {
    const r = await ask(s, { jobs: [], terraced: job });
    const im = r.images?.[0];
    if (im) return { href: im.href ?? encodeHere(im.rgba!, im.w, im.h, !!s.layers), place: im.place, timing: r.timing };
  } catch {
    /* below */
  }
  const [v] = await drawHere(s, job);
  return { href: encodeHere(v.rgba, v.w, v.h, !!s.layers), place: v.place };
}

/** Explore was entered on a terraced plate: give the live plate its plan view. Only the plan is
 * drawn (for the sky the plate shows) and slipped in beside the oblique image, which Explore
 * hides once it is there; the light clock's later plates carry both. */
export async function ensurePlan(layer: Layer): Promise<void> {
  if (!isTerraced(lightState.preset)) return;
  planWanted = true;
  const live = layer.live;
  if (!live || live.querySelector(".lt-plan")) return;
  const ob = live.querySelector(".lt-oblique");
  if (!ob) return; // an unlit plate: nothing to explore in plan
  const s = layer.study;
  const sky = layer.sky ?? skyFor(s);
  try {
    const t0 = performance.now();
    const im = await planImage(s, sky, terracedScales(layer).plan);
    if (!layer.el.isConnected || layer.live !== live || live.querySelector(".lt-plan")) return;
    const el = document.createElementNS("http://www.w3.org/2000/svg", "image");
    el.setAttribute("href", im.href);
    el.setAttribute("class", "lt-plan");
    const f3 = (v: number) => String(+v.toFixed(3));
    el.setAttribute("x", f3(im.place.x));
    el.setAttribute("y", f3(im.place.y));
    el.setAttribute("width", f3(im.place.w));
    el.setAttribute("height", f3(im.place.h));
    el.setAttribute("preserveAspectRatio", "none");
    ob.after(el);
    const fig = layer.el.closest<HTMLElement>("[data-terrain]");
    if (fig) fig.dataset.planTiming = JSON.stringify({ ...im.timing, total: Math.round(performance.now() - t0) });
  } catch {
    /* Explore keeps the oblique plate */
  }
}

/** One keyframe for the sun slider (./slider.ts): the plate for this sky, drawn by the worker
 * exactly as the resting plate is (same treatment, ramp and inks) but lean (no Explore-only
 * layers) and at `scale` pixels per cell. Null without a worker that can finish the markup: the
 * slider then stays off rather than loading the main thread. */
export async function keyframe(s: StudyData, sky: Sky, scale: number): Promise<{ markup: string; ms: number } | null> {
  const preset = lightState.preset;
  if (saveData()) return null;
  if (isTerraced(preset)) {
    const r = await terracedFor(s, sky, scale, true);
    return r.markup ? { markup: r.markup, ms: r.ms } : null;
  }
  if (!isRaster(preset)) return null;
  const t = treatmentFor(s.id, preset);
  const job: RasterJob = { sky, style: preset, daylight: lightState.daylight, ve: t.light.ve, sigma: t.light.sigma * styleFor(preset).sigma, scale };
  try {
    const svg = { contours: new URL(s.assets.contours, location.href).href, study: renderStudy(s), lean: true };
    const r = await ask(s, { jobs: [], raster: job, svg });
    return r.svg ? { markup: r.svg, ms: r.ms ?? 0 } : null;
  } catch {
    return null;
  }
}

/** Parse plate markup into an SVG element for the stage (as build() does for the live plate). */
export function parsePlate(markup: string, cls: string): SVGSVGElement {
  const tpl = document.createElement("template");
  tpl.innerHTML = markup;
  const svg = tpl.content.firstElementChild as SVGSVGElement;
  svg.setAttribute("class", cls);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  return svg;
}

/** The renderer's view of a study (structured-cloneable, for the worker). */
function renderStudy(s: StudyData): RenderStudy {
  const { id, cols, rows, interval, indexInterval, view, rot, originX, originY, cell, gridSpacing } = s;
  return { id, cols, rows, interval, indexInterval, view, rot, originX, originY, cell, gridSpacing };
}

/** Stage timings of the last terraced plate (worker), shown on the figure for diagnostics. */
let lastTiming: Record<string, number> | null = null;

interface Lit {
  opts: RenderOptions;
  /** The finished plate markup, when the worker rendered it. */
  markup?: string;
  ms: number;
  /** For tests and diagnostics: what lit the plate. */
  kind: string;
}

/** Light the study for this sky, under the current treatment. `bare` = no elevation download
 * (Save-Data, or it failed): an honest unlit plate in the right colours for the hour. */
async function light(s: StudyData, sky: Sky, bare = false, px?: { scale: number; plan: number }): Promise<Lit> {
  const preset = lightState.preset;
  if (isTerraced(preset)) {
    // Unlit: the build's own artwork, which fills the frame, instead of an empty plate.
    const bareOpts: RenderOptions = { inks: TERRACED_INKS, terraced: {}, raster: { href: s.assets.art, ...s.view } };
    if (bare) return { opts: bareOpts, ms: 0, kind: "none" };
    try {
      const r = await terracedFor(s, sky, px?.scale ?? SCALE, false, px?.plan);
      if (r.timing) lastTiming = { ...r.timing, scale: px?.scale ?? SCALE, ...(planWanted && px ? { planScale: px.plan } : {}) };
      if (r.markup) return { opts: bareOpts, markup: r.markup, ms: r.ms, kind: "terraced" };
      if (r.opts) return { opts: r.opts, ms: r.ms, kind: "terraced" };
    } catch {
      /* below */
    }
    return { opts: bareOpts, ms: 0, kind: "none" };
  }
  if (isRaster(preset)) {
    const k = inks(styleFor(preset, lightState.daylight), weights(sky));
    if (bare) return { opts: { inks: k }, ms: 0, kind: "none" };
    try {
      const r = await rasterFor(s, preset, sky);
      if ("markup" in r) return { opts: { inks: k }, markup: r.markup, ms: r.ms, kind: "raster" };
      const toneAt = toneSampler(r.tone, s.cols, s.rows);
      return { opts: { inks: k, toneAt, raster: { href: r.href, x: 0, y: 0, w: s.cols, h: s.rows } }, ms: r.ms, kind: "raster" };
    } catch {
      return { opts: { inks: k }, ms: 0, kind: "none" };
    }
  }
  const plan = planPlate(treatmentFor(s.id, preset), sky);
  if (bare || !plan.jobs.length) return { opts: { night: plan.night }, ms: 0, kind: "none" };
  try {
    const { paths, ms } = await traceJobs(s, plan.jobs);
    const shade: ShadeLayer[] = [];
    plan.jobs.forEach((job, j) => paths[j].forEach((d, i) => shade.push({ d, ...job.paint[i] })));
    return { opts: { night: plan.night, shade }, ms, kind: plan.jobs.map((j) => j.kind).join(",") };
  } catch {
    return { opts: { night: plan.night }, ms: 0, kind: "none" };
  }
}

// ── Plate ─────────────────────────────────────────────────────────────────

function build(c: Contours | null, s: StudyData, lit: Lit): SVGSVGElement {
  const markup = lit.markup ?? renderSvg(c!, s, treatmentFor(s.id, lightState.preset), { grid: true, secondaries: true, primaries: true, ...lit.opts });
  return parsePlate(markup, "terrain__live");
}

const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Put `next` on top of `prev` (the static image or the previous live drawing) and fade it in. */
function crossfade(layer: Layer, next: SVGSVGElement, prev: Element | null) {
  if (prev?.tagName.toLowerCase() === "svg") {
    const vb = prev.getAttribute("viewBox"); // keep Explore's camera
    if (vb) next.setAttribute("viewBox", vb);
  }
  const fade = !reduced() && !!prev;
  if (fade) next.style.opacity = "0";
  layer.stage.insertBefore(next, layer.marker);
  layer.live = next;
  if (!prev) return;
  if (!fade) {
    prev.remove();
    return;
  }
  next.getBoundingClientRect();
  next.style.transition = `opacity ${FADE_MS}ms cubic-bezier(0.37, 0, 0.63, 1)`;
  next.style.opacity = "1";
  setTimeout(() => {
    prev.remove();
    next.style.removeProperty("transition");
    next.style.removeProperty("opacity");
  }, FADE_MS + 50);
}

/** Set on a layer (by the pre-paint script, or for a new study) while its placeholder is held
 * back: the first plate shown is then the lit one, faded up from the paper. */
export const WAITING = "terrain__layer--waiting";
const REVEAL_MS = 600;

/** Show the first lit plate of a layer whose placeholder was never shown. A layer that is itself
 * fading in (a new study) needs no fade of its own. */
function reveal(layer: Layer, next: SVGSVGElement, img: Element | null) {
  img?.remove();
  const fade = !reduced() && layer.el.style.opacity !== "0";
  if (fade) next.style.opacity = "0";
  layer.stage.insertBefore(next, layer.marker);
  layer.live = next;
  layer.el.classList.remove(WAITING);
  if (!fade) return;
  next.getBoundingClientRect();
  next.style.transition = `opacity ${REVEAL_MS}ms cubic-bezier(0.37, 0, 0.63, 1)`;
  next.style.opacity = "1";
  setTimeout(() => {
    next.style.removeProperty("transition");
    next.style.removeProperty("opacity");
  }, REVEAL_MS + 50);
}

export async function attachLive(layer: Layer): Promise<void> {
  if (layer.live) return;
  const s = layer.study;
  const t0 = performance.now();
  const sky = skyFor(s);
  // The continuous treatments normally get finished markup from the worker, which fetches the
  // contours itself; the page fetches them only to draw the plate on its own.
  const contours = isRaster(lightState.preset) || isTerraced(lightState.preset) ? null : loadContours(s);
  const terraced = isTerraced(lightState.preset);
  const px = terraced ? terracedScales(layer) : undefined;
  const lit = await light(s, sky, saveData(), px);
  if (px) drawnScale.set(layer, px.scale);
  const c = lit.markup ? null : await (contours ?? loadContours(s));
  if (layer.live) return;
  const svg = build(c, s, lit);
  const img = layer.img;
  layer.img = null;
  if (layer.el.classList.contains(WAITING)) reveal(layer, svg, img);
  else crossfade(layer, svg, img);
  lightState.sky = sky;
  layer.sky = sky;
  const fig = layer.el.closest<HTMLElement>("[data-terrain]");
  if (fig) {
    fig.dataset.sunMs = String(Math.round(lit.ms));
    fig.dataset.sunTotalMs = String(Math.round(performance.now() - t0));
    fig.dataset.sky = lit.kind;
    if (lastTiming) fig.dataset.sunTiming = JSON.stringify(lastTiming);
  }
}

/** Keep the light current: every two minutes, while this layer is on screen. Returns a stop. */
export function startClock(layer: Layer, fig: HTMLElement): () => void {
  if (saveData()) return () => {};
  let busy = false;
  const tick = async (force = false) => {
    // Held while the sun slider is in use: it hands the plate back to the clock when done.
    if (busy || lightState.scrub || document.hidden || !layer.live || !layer.el.isConnected) return;
    const s = layer.study;
    const sky = skyFor(s);
    showSky(fig, s, sky);
    const last = layer.sky;
    const moved =
      !last ||
      Math.abs(sky.sun.altitude - last.sun.altitude) > 0.2 ||
      Math.abs(sky.sun.azimuth - last.sun.azimuth) > 0.3 ||
      Math.abs(sky.moon.altitude - last.moon.altitude) > 0.3 ||
      Math.abs(sky.night - last.night) > 0.01;
    if (!moved && !force) return;
    busy = true;
    try {
      const px = isTerraced(lightState.preset) ? terracedScales(layer) : undefined;
      const lit = await light(s, sky, false, px);
      const c = lit.markup ? null : await loadContours(s);
      if (!layer.el.isConnected || !layer.live) return;
      crossfade(layer, build(c, s, lit), layer.live);
      if (px) drawnScale.set(layer, px.scale);
      layer.sky = sky;
      lightState.sky = sky;
    } catch {
      /* keep the current plate */
    } finally {
      busy = false;
    }
  };
  // The terraced plate is drawn at the device's resolution: when a rotation or resize changes the
  // scale it needs, redraw it (debounced; the same sky, so only the pixel density changes).
  let ro: ResizeObserver | null = null;
  let rt = 0;
  if (typeof ResizeObserver === "function") {
    ro = new ResizeObserver(() => {
      clearTimeout(rt);
      rt = window.setTimeout(() => {
        if (!isTerraced(lightState.preset) || !layer.live) return;
        const want = terracedScales(layer).scale;
        if (want !== drawnScale.get(layer)) void tick(true);
      }, 400);
    });
    ro.observe(layer.stage);
  }
  const id = lightState.fixed ? 0 : window.setInterval(() => void tick(), UPDATE_MS);
  const onVis = () => !document.hidden && !lightState.fixed && tick();
  document.addEventListener("visibilitychange", onVis);
  layer.tick = tick;
  return () => {
    layer.tick = undefined;
    if (id) clearInterval(id);
    clearTimeout(rt);
    ro?.disconnect();
    document.removeEventListener("visibilitychange", onVis);
  };
}

/** Slow back-and-forth drift along composition.drift. cycleSeconds is the whole cycle (out
 * and back, SPEC §6.5: 60–180 s), so each leg takes half of it; eased so it never snaps. The
 * stage is the default viewport, so percentages are grid-exact at any size. */
export function startDrift(layer: Layer): Animation {
  const s = layer.study;
  const [dx, dy] = s.drift;
  return layer.stage.animate(
    [
      { transform: "translate(0%, 0%)" },
      { transform: `translate(${(-dx / s.view.w) * 100}%, ${(-dy / s.view.h) * 100}%)` },
    ],
    {
      duration: (s.cycle * 1000) / 2,
      iterations: Infinity,
      direction: "alternate",
      easing: "cubic-bezier(0.37, 0, 0.63, 1)", // ease-in-out sine
    },
  );
}

/** The drift offset currently on screen, in grid units. */
export function currentOffset(layer: Layer): [number, number] {
  const t = getComputedStyle(layer.stage).transform;
  if (!t || t === "none") return [0, 0];
  const m = new DOMMatrixReadOnly(t);
  const s = layer.study;
  return [(-m.e / layer.stage.offsetWidth) * s.view.w, (-m.f / layer.stage.offsetHeight) * s.view.h];
}

/** Point the live SVG at a camera rectangle (view space) and keep the marker on its spot. */
export function setCamera(layer: Layer, cam: Camera) {
  layer.live?.setAttribute("viewBox", `${cam.x} ${cam.y} ${cam.w} ${cam.h}`);
  const s = layer.study;
  const [u, v] = gridToView(s, s.marker[0], s.marker[1]);
  layer.marker.style.setProperty("--mx", `${((u - cam.x) / cam.w) * 100}%`);
  layer.marker.style.setProperty("--my", `${((v - cam.y) / cam.h) * 100}%`);
}
