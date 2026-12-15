/**
 * The live plate (lazy chunk): the study drawn by the very same renderer and treatment that
 * wrote the build-time static.svg (../render/), but lit by the real sun or moon over the place
 * at this moment. The light is computed from elevation.bin in a Web Worker (./sun-worker.ts)
 * and crossfades in over the time-neutral static plate; it is recomputed every two minutes
 * as the sun moves. Below civil twilight the plate turns to its night form, moonlit when the
 * moon is up. The drawing covers the whole processing grid, so the composition can drift and
 * Explore can pan and zoom across real terrain; hairlines and the survey grid are drawn too,
 * hidden until Explore.
 */
import type { Layer } from "./layer";
import type { StudyData } from "./types";
import { gridToView, type Camera } from "./geom";
import { loadElevation } from "./elevation";
import { lightState, now } from "./light-state";
import { renderSvg, type ContoursV2, type ShadeLayer } from "../render/svg";
import { treatmentFor } from "../render/treatments";
import { planPlate, type PlatePlan, type ToneJob } from "../render/plate";
import { skyAt, skyCaption, type Sky } from "../render/sun";
import type { ToneRequest, ToneResponse } from "./sun-worker";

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

/** Trace the tone plates of a plan (in the worker, or on the main thread if it is unavailable). */
async function traceJobs(s: StudyData, jobs: ToneJob[]): Promise<{ paths: string[][]; ms: number }> {
  const e = await loadElevation(s);
  const req = (w: Worker) =>
    new Promise<ToneResponse>((ok, fail) => {
      const r: ToneRequest = {
        seq: ++seq,
        id: s.id,
        cols: s.cols,
        rows: s.rows,
        cell: s.cell,
        jobs: jobs.map(({ light, sigma, steps }) => ({ light, sigma, steps })),
      };
      if (!sent.has(s.id)) r.data = e.data.slice(); // a copy: Explore keeps reading its own
      pending.set(r.seq, { ok, fail });
      w.postMessage(r);
      sent.add(s.id);
    });
  const w = getWorker();
  if (w) {
    try {
      const r = await req(w);
      return { paths: r.paths!, ms: r.ms ?? 0 };
    } catch {
      /* fall through to the main thread */
    }
  }
  const t0 = performance.now();
  const { surface, tones } = await import("../render/shade");
  const paths = jobs.map((j) => tones(surface({ cols: s.cols, rows: s.rows, data: e.data }, j.sigma), s.cell, j.light, j.steps));
  return { paths, ms: performance.now() - t0 };
}

async function shadeFor(s: StudyData, plan: PlatePlan): Promise<{ shade: ShadeLayer[]; ms: number }> {
  if (!plan.jobs.length) return { shade: [], ms: 0 };
  const { paths, ms } = await traceJobs(s, plan.jobs);
  const shade: ShadeLayer[] = [];
  plan.jobs.forEach((job, j) => paths[j].forEach((d, i) => shade.push({ d, ...job.paint[i] })));
  return { shade, ms };
}

// ── Plate ─────────────────────────────────────────────────────────────────

function build(c: Contours, s: StudyData, plan: PlatePlan, shade: ShadeLayer[]): SVGSVGElement {
  const markup = renderSvg(c, s, treatmentFor(s.id, lightState.preset), {
    grid: true,
    secondaries: true,
    shade,
    night: plan.night,
  });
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
  let plan = planPlate(treatmentFor(s.id, lightState.preset), sky);
  const contours = loadContours(s);
  let lit: { shade: ShadeLayer[]; ms: number } = { shade: [], ms: 0 };
  try {
    if (saveData()) throw new Error("save-data: no elevation download for the light");
    lit = await shadeFor(s, plan);
  } catch {
    // No elevation (or Save-Data): an unlit plate, honestly flat, at the right time of day.
    plan = { night: plan.night, jobs: [] };
  }
  const c = await contours;
  if (layer.live) return;
  const svg = build(c, s, plan, lit.shade);
  const img = layer.img;
  layer.img = null;
  crossfade(layer, svg, img);
  lightState.sky = sky;
  layer.sky = sky;
  const fig = layer.el.closest<HTMLElement>("[data-terrain]");
  if (fig) {
    fig.dataset.sunMs = String(Math.round(lit.ms));
    fig.dataset.sunTotalMs = String(Math.round(performance.now() - t0));
    fig.dataset.sky = plan.jobs.map((j) => j.kind).join(",") || "none";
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
      const plan = planPlate(treatmentFor(s.id, lightState.preset), sky);
      const [c, lit] = await Promise.all([loadContours(s), shadeFor(s, plan)]);
      if (!layer.el.isConnected || !layer.live) return;
      crossfade(layer, build(c, s, plan, lit.shade), layer.live);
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
