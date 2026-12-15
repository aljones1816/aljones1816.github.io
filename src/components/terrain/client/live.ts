/**
 * The live plate (lazy chunk): the study drawn by the very same renderer and treatment that
 * wrote the build-time static.svg (../render/), but lit by the real sun or moon over the place
 * at this moment. The light is computed from elevation.bin in a Web Worker (./sun-worker.ts):
 * for the continuous treatments an image of the light printed through the sky's tonal ramp
 * (../render/palette.ts), placed under the vector water and contours; for "aquatint" traced tone
 * rings. It crossfades in over the time-neutral static plate and is recomputed every two
 * minutes as the sky moves; dusk and night are part of the same continuous palette. The
 * drawing covers the whole processing grid, so the composition can drift and Explore can pan
 * and zoom across real terrain; hairlines and the survey grid are drawn too, hidden until
 * Explore.
 */
import type { Layer } from "./layer";
import type { StudyData } from "./types";
import { gridToView, type Camera } from "./geom";
import { loadElevation } from "./elevation";
import { lightState, now } from "./light-state";
import { renderSvg, type ContoursV2, type RenderOptions, type ShadeLayer } from "../render/svg";
import { isRaster, treatmentFor, type RasterPreset } from "../render/treatments";
import { planPlate, type ToneJob } from "../render/plate";
import { inks, STYLES, toneSampler, weights } from "../render/ramp";
import { skyAt, skyCaption, type Sky } from "../render/sun";
import type { RasterJob, ToneRequest, ToneResponse } from "./sun-worker";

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

/** The caption line under the plate: the sun's (or moon's) real position and local time. */
export function showSky(fig: HTMLElement, s: StudyData, sky: Sky = skyFor(s)) {
  const el = fig.querySelector<HTMLElement>('[data-t="sky"]');
  if (!el) return;
  el.textContent = skyCaption(sky, s.timeZone);
  el.classList.add("is-set");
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
async function ask(s: StudyData, job: Pick<ToneRequest, "jobs" | "raster">): Promise<ToneResponse> {
  const e = await loadElevation(s);
  const w = getWorker();
  if (!w) throw new Error("no worker");
  return new Promise<ToneResponse>((ok, fail) => {
    const r: ToneRequest = { seq: ++seq, id: s.id, cols: s.cols, rows: s.rows, cell: s.cell, ...job };
    if (!sent.has(s.id)) r.data = e.data.slice(); // a copy: Explore keeps reading its own
    pending.set(r.seq, { ok, fail });
    w.postMessage(r);
    sent.add(s.id);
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

function encodeHere(rgba: Uint8ClampedArray, w: number, h: number): string {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d")!;
  const img = ctx.createImageData(w, h);
  img.data.set(rgba);
  ctx.putImageData(img, 0, 0);
  return c.toDataURL("image/webp", 0.9); // PNG where WebP encoding is unsupported
}

/** Pixels per grid cell of the lit image: twice the grid, so the browser's own smoothing never
 * shows cells, even on a large plate. */
const SCALE = 2;

/** The continuous plate's image for this sky (worker, else main thread), and its tone grid. */
async function rasterFor(s: StudyData, preset: RasterPreset, sky: Sky): Promise<{ href: string; tone: Uint8Array; ms: number }> {
  const t = treatmentFor(s.id, preset);
  const style = STYLES[preset];
  const job: RasterJob = { sky, style: preset, ve: t.light.ve, sigma: t.light.sigma * style.sigma, scale: SCALE };
  try {
    const r = await ask(s, { jobs: [], raster: job });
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

interface Lit {
  opts: RenderOptions;
  ms: number;
  /** For tests and diagnostics: what lit the plate. */
  kind: string;
}

/** Light the study for this sky, under the current treatment. `bare` = no elevation download
 * (Save-Data, or it failed): an honest unlit plate in the right colours for the hour. */
async function light(s: StudyData, sky: Sky, bare = false): Promise<Lit> {
  const preset = lightState.preset;
  if (isRaster(preset)) {
    const k = inks(STYLES[preset], weights(sky));
    if (bare) return { opts: { inks: k }, ms: 0, kind: "none" };
    try {
      const { href, tone, ms } = await rasterFor(s, preset, sky);
      const toneAt = toneSampler(tone, s.cols, s.rows);
      return { opts: { inks: k, toneAt, raster: { href, x: 0, y: 0, w: s.cols, h: s.rows } }, ms, kind: "raster" };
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

function build(c: Contours, s: StudyData, lit: Lit): SVGSVGElement {
  const markup = renderSvg(c, s, treatmentFor(s.id, lightState.preset), { grid: true, secondaries: true, ...lit.opts });
  const tpl = document.createElement("template");
  tpl.innerHTML = markup;
  const svg = tpl.content.firstElementChild as SVGSVGElement;
  svg.setAttribute("class", "terrain__live");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  return svg;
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

export async function attachLive(layer: Layer): Promise<void> {
  if (layer.live) return;
  const s = layer.study;
  const t0 = performance.now();
  const sky = skyFor(s);
  const contours = loadContours(s);
  const lit = await light(s, sky, saveData());
  const c = await contours;
  if (layer.live) return;
  const svg = build(c, s, lit);
  const img = layer.img;
  layer.img = null;
  crossfade(layer, svg, img);
  lightState.sky = sky;
  layer.sky = sky;
  const fig = layer.el.closest<HTMLElement>("[data-terrain]");
  if (fig) {
    fig.dataset.sunMs = String(Math.round(lit.ms));
    fig.dataset.sunTotalMs = String(Math.round(performance.now() - t0));
    fig.dataset.sky = lit.kind;
  }
}

/** Keep the light current: every two minutes, while this layer is on screen. Returns a stop. */
export function startClock(layer: Layer, fig: HTMLElement): () => void {
  if (lightState.fixed || saveData()) return () => {};
  let busy = false;
  const tick = async () => {
    if (busy || document.hidden || !layer.live || !layer.el.isConnected) return;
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
    if (!moved) return;
    busy = true;
    try {
      const [c, lit] = await Promise.all([loadContours(s), light(s, sky)]);
      if (!layer.el.isConnected || !layer.live) return;
      crossfade(layer, build(c, s, lit), layer.live);
      layer.sky = sky;
      lightState.sky = sky;
    } catch {
      /* keep the current plate */
    } finally {
      busy = false;
    }
  };
  const id = setInterval(tick, UPDATE_MS);
  const onVis = () => !document.hidden && tick();
  document.addEventListener("visibilitychange", onVis);
  return () => {
    clearInterval(id);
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
