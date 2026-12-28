/**
 * The day in paper (lazy chunk, loaded once the live plate is up): one small picture under the
 * plate, cut from the same paper, that shows the sky and sets the hour.
 *
 * It is the 24 hours around solar noon, left to right, seen as a landscape. Night is the page itself;
 * daylight is a stack of sheets, each a step lighter than the page: each sheet rises from the horizon at
 * the moment the sun passes its height (18, 12 and 6 degrees below, the horizon, 6 above), so
 * the ridgelines meet the ground at the real dawns and dusks and a winter day is a low hill of
 * light. The sun and the moon stand at the present hour at a height that follows their real
 * altitude (straight overhead touches the top; the climb is quickest near the horizon, see
 * LIFT), the moon with its phase, and set behind the land, which is three sheets in the study's
 * own colours.
 *
 * A thread marks the hour. Press or drag anywhere on the picture (or use the arrow keys) and
 * the plate is lit for that time; letting go (or Escape, or leaving it) springs back to the
 * present and into the live plate.
 *
 * Lighting a plate takes ~150 ms in the worker on a desktop (far more on a phone), too slow to
 * follow a finger, so the day is pre-rendered: once the live plate is up, while the page is
 * visible and the browser idle, the worker draws the plate every ~15 minutes from civil dawn to
 * civil dusk with exactly the resting plate's renderer and treatment (live.ts keyframe(), lean
 * and at two pixels per cell), nearest the present first. The control enables as soon as two
 * keyframes bracket now and widens as the rest arrive. While
 * dragging, the two keyframes either side of the slider's time are stacked over the live plate,
 * the upper one at the fraction between them: an exact linear dissolve, contours included.
 *
 * While the slider is in use the ambient drift is held, and so is the two-minute light clock
 * (lightState.scrub); letting go hands the plate and the caption back to it.
 */
import type { Layer } from "./layer";
import { lightState, now } from "./light-state";
import { keyframe, parsePlate, showSky } from "./live";
import { CUT } from "../render/cut/studies";
import { dayWindow, localClock, moonPosition, skyAt, skyCaptionAt, skyPhrase, sunPosition, type DayWindow, type Sky } from "../render/sun";

export interface SliderHost {
  fig: HTMLElement;
  reduce: MediaQueryList;
  /** Hold (or release) the ambient drift while the slider is in use. */
  hold(on: boolean): void;
}

export interface SunSlider {
  /** The layer whose plate the slider lights; null while studies are switching. */
  setLayer(l: Layer | null): void;
}

const MIN = 60_000;
/** Keyframe spacing: by day and through twilight, and at night (softer light, slower change). */
const STEP_MS = 15 * MIN;
const NIGHT_STEP_MS = 30 * MIN;
const HALF_DAY = 720 * MIN;
/** Keyframe resolution: pixels per grid cell (the resting plate uses 3). */
const SCALE = 2;
/** Keyframes kept parsed into SVG elements at once (the markup of all of them is kept). */
const PARSED = 6;
/** Keyboard steps. */
const KEY_STEP = 10 * MIN;
const PAGE_STEP = 60 * MIN;
/** The picture, in CSS pixels: its height, and how far down the horizon is. */
const H = 64;
const Y0 = 45;
/** Height of a body straight overhead above the horizon. */
const RISE = Y0 - 8;
const RAD = Math.PI / 180;
/** The sky's sheets, back to front: the sun's height at which each meets the horizon. */
/** Night is the page itself; each sheet is a step lighter, from the page towards white paper. */
const SHEETS: [number, string][] = [
  [-18, "#d8e8ed"],
  [-12, "#dcebef"],
  [-6, "#e1eef1"],
  [0, "#e7f2f4"],
  [6, "#eef6f8"],
];
/** Degrees of sun over which a sheet climbs from the horizon to the top of the picture. */
const CLIMB = 22;
/** The land where a study has no paper of its own. */
const LAND = ["#EADFBF", "#AFBF8B", "#5C8C6E", "#215752"];
/**
 * How much of RISE a body at a given sine of altitude takes: straight overhead still touches the
 * top, but the climb is quick near the horizon, so that a low winter sun (23° at noon in Maine)
 * stands three quarters of the way up instead of resting on the land, and its arc is worth dragging.
 */
const LIFT = 0.25;
const bodyY = (alt: number) => {
  const s = Math.sin(alt * RAD);
  return Y0 - (((1 + LIFT) * s) / (Math.abs(s) + LIFT)) * RISE;
};
/** A small repeatable random stream (the lie of the land), seeded by the study. */
const rng = (seed: string) => {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
};

interface Frame {
  t: number;
  sky: Sky;
  markup: string | null;
  /** The keyframe as shown: its decoded image under its vector layer (see plate()). */
  el: HTMLElement | null;
  used: number;
  /** The keyframe's lit image, decoded ahead of use (see decode()); null until then. */
  img: HTMLImageElement | null;
}

const svgEl = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string> = {}) => {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
};
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
/** The snap back to now: a spring's rate (rad/s) and damping ratio, and how long it is given. */
const SPRING = 9;
const DAMP = 0.7;
const SWING = Math.sqrt(1 - DAMP * DAMP);
const SNAP_MS = 720;
const smooth = (a: number, b: number, x: number) => {
  const u = clamp((x - a) / (b - a), 0, 1);
  return u * u * (3 - 2 * u);
};

export function createSunSlider(host: SliderHost): SunSlider {
  const { fig, reduce } = host;
  const timeEl = fig.querySelector<HTMLElement>('[data-t="time"]');
  const textEl = fig.querySelector<HTMLElement>('[data-t="sky"]');
  if (!timeEl || !textEl) return { setLayer() {} };
  const text: HTMLElement = textEl;

  // ── The picture ───────────────────────────────────────────────────────
  const dial = document.createElement("span");
  dial.className = "terrain__day";
  dial.setAttribute("role", "slider");
  dial.tabIndex = 0;
  dial.setAttribute("aria-label", "Time of day lighting the plate");
  dial.setAttribute("aria-disabled", "true");
  const el = (cls: string) => {
    const e = document.createElement("span");
    e.className = cls;
    e.setAttribute("aria-hidden", "true");
    return e;
  };
  const scene = svgEl("svg", { class: "terrain__day-scene", "aria-hidden": "true", focusable: "false" });
  const defs = svgEl("defs");
  defs.innerHTML =
    '<filter id="terrain-day-lift" x="-20%" y="-60%" width="140%" height="220%"><feDropShadow dx="0" dy="1" stdDeviation="1.1" flood-color="#17303b" flood-opacity="0.2"/></filter>' +
    '<filter id="terrain-day-cast" x="-60%" y="-60%" width="220%" height="220%"><feDropShadow dx="0.6" dy="1.2" stdDeviation="1" flood-color="#17303b" flood-opacity="0.3"/></filter>';
  const skyG = svgEl("g", { class: "sky" });
  const landG = svgEl("g", { class: "land" });
  const sun = svgEl("circle", { class: "sun", r: "7", filter: "url(#terrain-day-cast)" });
  const moon = svgEl("g", { class: "moon", filter: "url(#terrain-day-cast)" });
  const moonLit = svgEl("path", { class: "lit" });
  moon.append(svgEl("circle", { class: "disc", r: "6" }), moonLit);
  // The thread runs behind the sun and the moon, and over the land.
  const threadSky = svgEl("path", { class: "thread" });
  const threadLand = svgEl("path", { class: "thread" });
  scene.append(defs, skyG, threadSky, moon, sun, landG, threadLand);
  const nowMark = el("terrain__day-now");
  const handle = el("terrain__day-thread");
  dial.append(scene, nowMark, handle);
  timeEl.append(dial);

  // ── State ─────────────────────────────────────────────────────────────
  let layer: Layer | null = null;
  let win: DayWindow | null = null;
  let frames: Frame[] = [];
  /** The slider's span: the 24 hours around the day's solar noon. */
  let from = 0;
  let to = 0;
  let lo = 0;
  let hi = -1; // ready keyframes: a contiguous run lo…hi around now
  let gen = 0;
  let tz = "UTC";
  let lat = 0;
  let lon = 0;
  let useClock = 0;

  /** "idle" | "drag" (pointer held) | "keys" (moved from the keyboard) | "return" (easing back). */
  let mode: "idle" | "drag" | "keys" | "return" = "idle";
  let shown = 0; // the time on screen
  let target = 0; // the time asked for
  let alpha = 0; // keyframe stack opacity over the live plate
  let tween: { from: number; to: number; t0: number; dur: number; a0: number } | null = null;
  let raf = 0;
  let last = 0;
  let stack: HTMLElement | null = null;
  let under: Frame | null = null;
  let over: Frame | null = null;
  let onScreen = true;
  const stats = { n: 0, ms: 0, bytes: 0, t0: 0 };

  const nowMs = () => now().getTime();
  const span = () => (win ? to - from : 1);
  const u = (t: number) => (win ? clamp((t - from) / span(), 0, 1) : 0);
  /** The day sampled every five minutes: how high the sun stands. */
  let day: number[] = [];
  let width = 0;
  const readyFrom = () => frames[lo]?.t ?? 0;
  const readyTo = () => frames[hi]?.t ?? 0;
  const enabled = () => !!layer && hi > lo && !fig.classList.contains("terrain--exploring");
  const instant = () => reduce.matches;

  new IntersectionObserver((e) => (onScreen = e[e.length - 1].isIntersecting)).observe(fig);

  // ── Drawing the picture ───────────────────────────────────────────────
  function drawPlot() {
    width = dial.clientWidth;
    if (!win || !layer || width < 40) return;
    const W = width;
    scene.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const n = Math.round(span() / (5 * MIN));
    day = Array.from({ length: n + 1 }, (_, i) => sunPosition(new Date(from + (i / n) * span()), lat, lon).altitude);
    const rand = rng(layer.study.id);
    const sky: SVGElement[] = [];
    for (const [a, fill] of SHEETS) {
      if (!day.some((alt) => alt > a)) continue;
      let d = `M0 ${Y0 + 2}`;
      for (let i = 0; i <= n; i++) {
        const up = clamp((day[i] - a) / CLIMB, 0, 1);
        const top = Y0 - (Y0 - 3) * (1 - (1 - up) ** 2.4);
        d += `L${((i / n) * W).toFixed(1)} ${top.toFixed(1)}`;
      }
      sky.push(svgEl("path", { d: `${d}L${W} ${Y0 + 2}Z`, fill, filter: "url(#terrain-day-lift)" }));
    }
    skyG.replaceChildren(...sky);
    // The land: three sheets in the study's colours, the far one level with the horizon.
    const ramp = CUT[layer.study.id]?.ramp ?? LAND;
    const pick = (f: number) => ramp[Math.round(f * (ramp.length - 1))];
    const land: SVGElement[] = [svgEl("rect", { y: String(Y0), width: String(W), height: String(H - Y0), fill: pick(0.85) })];
    for (const [base, swell, fill] of [
      [Y0 + 5, 3.4, pick(0.5)],
      [Y0 + 12, 4.2, pick(0)],
    ] as const) {
      const waves = [0, 1, 2].map((j) => ({ k: ((1.2 + rand() * 2) * (j + 1) * Math.PI * 2) / 600, p: rand() * 6.28, a: swell / (j + 1.4) }));
      let d = `M0 ${H}`;
      for (let x = 0; x <= W + 4; x += 4) {
        const y = base + waves.reduce((s, w) => s + w.a * Math.sin(w.k * x + w.p), 0);
        d += `L${x} ${y.toFixed(1)}`;
      }
      land.push(svgEl("path", { d: `${d}L${W} ${H}Z`, fill, filter: "url(#terrain-day-lift)" }));
    }
    landG.replaceChildren(...land);
    placeSun(mode === "idle" ? clamp(nowMs(), from, to) : shown);
  }
  new ResizeObserver(() => {
    if (Math.abs(dial.clientWidth - width) >= 1) drawPlot();
  }).observe(dial);

  /** The picture takes the pointer once two keyframes bracket now; the thread goes as far as
   * the hours drawn so far. */
  function drawReady() {
    dial.setAttribute("aria-disabled", String(!enabled()));
    dial.classList.toggle("is-ready", enabled());
  }

  // ── Readout ───────────────────────────────────────────────────────────
  let lastLabel = "";
  let lastPhase = "";
  function placeSun(t: number) {
    if (!win) return;
    const sky = skyAt(new Date(t), lat, lon);
    const x = u(t) * width;
    threadSky.setAttribute("d", `M${x.toFixed(2)} 0V${Y0}`);
    threadLand.setAttribute("d", `M${x.toFixed(2)} ${Y0}V${H}`);
    sun.setAttribute("cx", x.toFixed(2));
    sun.setAttribute("cy", bodyY(sky.sun.altitude).toFixed(2));
    moon.setAttribute("transform", `translate(${x.toFixed(2)} ${bodyY(sky.moon.altitude).toFixed(2)})`);
    handle.style.left = `${(u(t) * 100).toFixed(3)}%`;
    dial.classList.toggle("is-late", u(t) > 0.5);
    // The phase: the lit limb on the right while waxing (as seen from the north).
    const f = Math.round(sky.moon.fraction * 20) / 20;
    const waxing = moonPosition(new Date(t + 6 * 60 * MIN), lat, lon).fraction > sky.moon.fraction;
    const key = `${f}${waxing}`;
    if (key !== lastPhase) {
      lastPhase = key;
      const r = 6;
      const rx = (r * Math.abs(1 - 2 * f)).toFixed(2);
      moonLit.setAttribute("d", `M0 ${-r}A${r} ${r} 0 0 1 0 ${r}A${rx} ${r} 0 0 ${f < 0.5 ? 0 : 1} 0 ${-r}Z`);
      moonLit.setAttribute("transform", waxing ? "" : "scale(-1 1)");
    }
    if (mode === "idle") return;
    const time = localClock(sky.at, tz);
    const label = skyCaptionAt(sky, time);
    if (label !== lastLabel) {
      text.textContent = lastLabel = label;
      dial.setAttribute("aria-valuenow", String(Math.round((t - from) / MIN)));
      dial.setAttribute("aria-valuetext", skyPhrase(sky, time));
    }
  }

  function restingValue() {
    if (!win || !layer) return;
    const t = clamp(nowMs(), from, to);
    const sky = skyAt(now(), lat, lon);
    dial.setAttribute("aria-valuemin", "0");
    dial.setAttribute("aria-valuemax", String(Math.round(span() / MIN)));
    dial.setAttribute("aria-valuenow", String(Math.round((t - from) / MIN)));
    dial.setAttribute("aria-valuetext", `Now: ${skyPhrase(sky, localClock(sky.at, tz))}`);
    nowMark.style.left = `${(u(t) * 100).toFixed(3)}%`;
  }

  // ── Keyframes ─────────────────────────────────────────────────────────
  const idle = () =>
    new Promise<void>((r) =>
      "requestIdleCallback" in window ? requestIdleCallback(() => r(), { timeout: 1500 }) : setTimeout(r, 40),
    );
  const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  async function render(g: number) {
    const l = layer!;
    const n = frames.length;
    const at = clamp(nowMs(), from, to);
    let c = 0;
    for (let i = 1; i < n; i++) if (Math.abs(frames[i].t - at) < Math.abs(frames[c].t - at)) c = i;
    const order = [c];
    for (let d = 1; order.length < n; d++) {
      if (c + d < n) order.push(c + d);
      if (c - d >= 0) order.push(c - d);
    }
    stats.n = stats.ms = stats.bytes = 0;
    stats.t0 = performance.now();
    for (const i of order) {
      await idle();
      while ((document.hidden || !onScreen) && g === gen) await pause(500);
      if (g !== gen) return;
      const f = frames[i];
      const r = await keyframe(l.study, f.sky, SCALE);
      if (g !== gen) return;
      if (!r) {
        // No worker able to draw the markup: the slider stays a caption.
        if (hi < lo) off(true);
        return;
      }
      f.markup = r.markup;
      f.img = await decode(r.markup);
      if (g !== gen) return;
      stats.n++;
      stats.ms += r.ms;
      stats.bytes += r.markup.length;
      // Grow the ready run while its neighbours are in.
      if (hi < lo) lo = hi = i;
      while (lo > 0 && frames[lo - 1].img) lo--;
      while (hi < n - 1 && frames[hi + 1].img) hi++;
      drawReady();
      fig.dataset.kf = `${stats.n}/${n}`;
      fig.dataset.kfWorkerMs = String(Math.round(stats.ms));
      fig.dataset.kfWallMs = String(Math.round(performance.now() - stats.t0));
      fig.dataset.kfBytes = String(stats.bytes);
    }
  }

  /** Decode a keyframe's image before it can be shown. An SVG <image> is decoded the first time
   * it paints, so without this the first drag over each keyframe flashes its flat ground for a
   * frame or two. Decoding through an <img> with the same data URL (off the main thread) fills
   * the browser's image cache the SVG then draws from; the element is kept with the frame so the
   * decoded image stays wanted while the keyframes exist.
   *
   * decoding="sync" is for Safari: decode() alone does not stop WebKit from decoding the image
   * again, asynchronously, the first time the <img> paints, and until that finishes it leaves
   * the whole keyframe (its ground box too) out of the frame. Dragging left, each new keyframe
   * enters as the opaque lower plate, so the live plate (dark at night) flashed through once per
   * keyframe on the first drag. Sync keeps that first paint whole; the bitmap is already decoded. */
  async function decode(markup: string): Promise<HTMLImageElement> {
    const img = new Image();
    img.decoding = "sync";
    const m = /<image href="([^"]+)"/.exec(markup);
    if (!m) return img;
    img.src = m[1];
    try {
      await img.decode();
    } catch {
      /* undecodable here: the SVG will still draw it, at worst late */
    }
    return img;
  }

  /** The picture shows only while there is a day to show. */
  const off = (v: boolean) => timeEl.classList.toggle("is-on", !v);

  function setLayer(l: Layer | null) {
    if (l === layer && win) return;
    endNow();
    gen++;
    stack?.remove();
    stack = null;
    under = over = null;
    frames = [];
    lo = 0;
    hi = -1;
    layer = l;
    win = null;
    off(true);
    drawReady();
    if (!l) return;
    const s = l.study;
    if (!s.lonLat || !s.timeZone || lightState.preset === "aquatint") return;
    [lon, lat] = s.lonLat;
    tz = s.timeZone;
    win = dayWindow(now(), lat, lon);
    if (!win) return;
    from = win.noon - HALF_DAY;
    to = win.noon + HALF_DAY;
    // Every 15 minutes from civil dawn to dusk (and a step either side), every 30 at night.
    const times: number[] = [];
    for (let t = from; t < to - 5 * MIN; ) {
      times.push(t);
      const day = t >= win.dawn - NIGHT_STEP_MS && t < win.dusk + STEP_MS;
      t += day ? STEP_MS : NIGHT_STEP_MS;
    }
    times.push(to);
    frames = times.map((t) => ({ t, sky: skyAt(new Date(t), lat, lon), markup: null, el: null, used: 0, img: null }));
    localClock(new Date(), tz); // warm the zone's formatter before anyone drags
    drawPlot();
    shown = target = clamp(nowMs(), from, to);
    mode = "idle";
    placeSun(shown);
    restingValue();
    drawReady();
    off(false);
    render(gen);
  }

  /** The day may have rolled over since the keyframes were drawn. */
  function fresh(): boolean {
    if (!win || !layer) return false;
    const w = dayWindow(now(), lat, lon);
    if (w && Math.abs(w.noon - win.noon) > 3600_000) {
      const l = layer;
      layer = null;
      setLayer(l);
      return false;
    }
    return true;
  }

  // ── The stack over the live plate ─────────────────────────────────────
  /** A keyframe ready to stack. The lit image is drawn by the frame's own <img>, already decoded
   * (decode()), not by the markup's SVG <image>: an SVG image decodes on first paint, and the
   * first pass of the slider over each keyframe flashed while it did. The <img> is placed
   * exactly where the SVG would place the image (grid units through the viewBox); the vector
   * layer (water, contours, shoreline) stays an SVG above it, and the ground colour, which only
   * shows outside the grid, goes on the box. A rotated frame keeps the image inside its SVG. */
  function build(f: Frame): HTMLElement {
    const svg = parsePlate(f.markup!, "terrain__kf-vec");
    const live = layer?.live?.getAttribute("viewBox");
    if (live) svg.setAttribute("viewBox", live);
    const box = document.createElement("div");
    box.className = "terrain__kf";
    const image = svg.querySelector("image");
    const rotated = !!svg.querySelector("g[transform]");
    const vb = (svg.getAttribute("viewBox") ?? "").split(/\s+/).map(Number);
    if (image && f.img?.complete && f.img.naturalWidth && !rotated && vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
      const [vx, vy, vw, vh] = vb;
      const n = (a: string) => Number(image.getAttribute(a)) || 0;
      const img = f.img;
      img.className = "terrain__kf-img";
      img.alt = "";
      img.style.left = `${((n("x") - vx) / vw) * 100}%`;
      img.style.top = `${((n("y") - vy) / vh) * 100}%`;
      img.style.width = `${(n("width") / vw) * 100}%`;
      img.style.height = `${(n("height") / vh) * 100}%`;
      image.remove();
      const ground = svg.querySelector("rect");
      if (ground) {
        box.style.backgroundColor = ground.getAttribute("fill") ?? "";
        ground.remove();
      }
      box.append(img);
    }
    box.append(svg);
    return box;
  }

  function plate(f: Frame): HTMLElement {
    f.used = ++useClock;
    if (!f.el) {
      f.el = build(f);
      // Forget the least recently used parsed plates beyond PARSED.
      const parsed = frames.filter((x) => x.el && x !== under && x !== over && x !== f).sort((a, b) => a.used - b.used);
      while (parsed.length > PARSED - 2) parsed.shift()!.el = null;
    }
    return f.el;
  }

  function paint(t: number) {
    if (!layer || hi <= lo) return;
    if (!stack) {
      stack = document.createElement("div");
      stack.className = "terrain__scrub";
      stack.setAttribute("aria-hidden", "true");
      layer.stage.insertBefore(stack, layer.marker);
    }
    let k = under && under.t <= t ? frames.indexOf(under) : lo;
    k = clamp(k, lo, hi - 1);
    while (k < hi - 1 && frames[k + 1].t <= t) k++;
    while (k > lo && frames[k].t > t) k--;
    const a = frames[k];
    const b = frames[k + 1];
    const f = clamp((t - a.t) / (b.t - a.t), 0, 1);
    if (a !== under || b !== over) {
      under = a;
      over = b;
      const ea = plate(a);
      const eb = plate(b);
      ea.style.opacity = "1";
      stack.replaceChildren(ea, eb);
    }
    over!.el!.style.opacity = f.toFixed(4);
    stack.style.opacity = alpha.toFixed(4);
  }

  function clearStack() {
    stack?.replaceChildren();
    if (stack) stack.style.opacity = "0";
    under = over = null;
  }

  // ── Motion ────────────────────────────────────────────────────────────
  function loop(ts: number) {
    raf = 0;
    const dt = last ? Math.min(64, ts - last) : 16;
    last = ts;
    if (mode === "return" && tween) {
      const p = instant() ? 1 : clamp((ts - tween.t0) / tween.dur, 0, 1);
      // A rubber band: a spring pulls the hour back to now, so the speed goes with the distance
      // pulled and every return takes the same time; it runs a little past now and settles.
      const s = ((ts - tween.t0) / 1000) * SPRING;
      const left = Math.exp(-DAMP * s) * (Math.cos(SWING * s) + (DAMP / SWING) * Math.sin(SWING * s));
      shown = clamp(tween.to + (tween.from - tween.to) * left * (1 - smooth(0.8, 1, p)), readyFrom(), readyTo());
      // Dissolve into the live plate over the second half, as the time arrives at now.
      alpha = tween.a0 * (1 - smooth(0.45, 1, p));
      paint(shown);
      placeSun(shown);
      if (p >= 1) return finish();
    } else if (mode === "drag" || mode === "keys") {
      const k = instant() ? 1 : 1 - Math.exp(-dt / (mode === "drag" ? 45 : 90));
      shown += (target - shown) * k;
      if (Math.abs(target - shown) < 1000) shown = target;
      alpha = instant() ? 1 : Math.min(1, alpha + dt / 140);
      paint(shown);
      placeSun(shown);
      if (shown === target && alpha === 1) return;
    } else return;
    raf = requestAnimationFrame(loop);
  }
  const kick = () => {
    if (!raf) {
      last = 0;
      raf = requestAnimationFrame(loop);
    }
  };

  function begin(m: "drag" | "keys"): boolean {
    if (!enabled() || !fresh()) return false;
    if (mode === "idle") {
      shown = clamp(nowMs(), from, to);
      alpha = 0;
    }
    if (mode === "return") tween = null;
    mode = m;
    lightState.scrub = true;
    host.hold(true);
    fig.classList.add("terrain--scrubbing");
    dial.classList.add("is-used");
    return true;
  }

  function aim(t: number) {
    target = clamp(t, readyFrom(), readyTo());
    kick();
  }

  /** Let go: spring back to now, dissolving into the live plate. */
  function release() {
    if (mode !== "drag" && mode !== "keys") return;
    const back = clamp(nowMs(), from, to);
    mode = "return";
    tween = { from: shown, to: back, t0: performance.now(), dur: SNAP_MS, a0: alpha };
    dial.classList.remove("is-active");
    if (instant()) return finish();
    kick();
  }

  function finish() {
    mode = "idle";
    tween = null;
    clearStack();
    alpha = 0;
    lastLabel = "";
    fig.classList.remove("terrain--scrubbing");
    dial.classList.remove("is-active");
    lightState.scrub = false;
    host.hold(false);
    if (layer) {
      shown = target = clamp(nowMs(), from, to);
      placeSun(shown);
      restingValue();
      showSky(fig, layer.study);
      layer.tick?.();
    }
  }

  /** Stop at once (study switch, Explore). */
  function endNow() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    if (mode !== "idle") finish();
  }

  // ── Input ─────────────────────────────────────────────────────────────
  /** The picture is the day laid out left to right: a press or a drag sets the time under the
   * pointer; letting go springs back to now. */
  const timeAt = (e: PointerEvent) => {
    const r = dial.getBoundingClientRect();
    return from + clamp((e.clientX - r.left) / r.width, 0, 1) * span();
  };

  let pointer: number | null = null;
  dial.addEventListener("pointerdown", (e) => {
    // A second finger while one drags is ignored; a press that lost its release is replaced.
    if (e.button !== 0 || (pointer !== null && pointer !== e.pointerId && dial.hasPointerCapture(pointer))) return;
    if (!begin("drag")) return;
    e.preventDefault();
    dial.focus({ preventScroll: true });
    pointer = e.pointerId;
    dial.classList.add("is-active");
    try {
      dial.setPointerCapture(e.pointerId);
    } catch {
      /* not a live pointer (synthetic): moves over the control still count */
    }
    aim(timeAt(e));
  });
  dial.addEventListener("pointermove", (e) => {
    if (mode !== "drag" || e.pointerId !== pointer) return;
    if (e.pointerType === "mouse" && e.buttons === 0) return up(e); // released where we missed it
    aim(timeAt(e));
  });
  const up = (e: PointerEvent) => {
    if (e.pointerId !== pointer) return;
    pointer = null;
    dial.classList.remove("is-active");
    if (mode === "drag") release();
  };
  for (const ev of ["pointerup", "pointercancel", "lostpointercapture"] as const) dial.addEventListener(ev, up);
  dial.addEventListener("blur", release);
  dial.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (mode === "keys" || mode === "drag") {
        e.preventDefault();
        release();
      }
      return;
    }
    const base = mode === "idle" || mode === "return" ? clamp(nowMs(), from, to) : target;
    let t: number | null = null;
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") t = base - KEY_STEP;
    else if (e.key === "ArrowRight" || e.key === "ArrowUp") t = base + KEY_STEP;
    else if (e.key === "PageDown") t = base - PAGE_STEP;
    else if (e.key === "PageUp") t = base + PAGE_STEP;
    else if (e.key === "Home") t = readyFrom();
    else if (e.key === "End") t = readyTo();
    if (t === null) return;
    e.preventDefault();
    if (mode === "keys" || (mode !== "drag" && begin("keys"))) aim(t);
  });

  // Explore takes the plate: let go at once, and stay off until it is done.
  new MutationObserver(() => {
    if (fig.classList.contains("terrain--exploring")) endNow();
    drawReady();
  }).observe(fig, { attributes: true, attributeFilter: ["class"] });

  return { setLayer };
}
