/**
 * The sky chart and the time ruler (lazy chunk, loaded once the live plate is up): two small
 * instruments in the caption, drawn in the map's own terms.
 *
 * The sky chart says where the sun and the moon are. It is a compass rose: north up like the
 * plate, the rim the horizon all round, the centre straight overhead, so a body stands at its
 * real bearing, nearer the middle the higher it is, and the light on the plate comes from where
 * the sun sits on the chart. A body below the horizon is an open ring just outside the rim. The
 * disc is pale by day and goes to ink at night, with the moon's lit limb showing its phase. The
 * day's paths of both are drawn across it.
 *
 * The time ruler sets the hour. It is a scale bar for the day, the 24 hours around solar noon:
 * ink for night, a mid tone for civil twilight, pale for daylight, a tick at each hour. Press or
 * drag anywhere along it (or use the arrow keys) and the plate is lit for that time, and stays
 * there; "Back to now" (or Escape) eases it back to the present and into the live plate.
 *
 * Lighting a plate takes ~150 ms in the worker on a desktop (far more on a phone), too slow to
 * follow a finger, so the day is pre-rendered: once the live plate is up, while the page is
 * visible and the browser idle, the worker draws the plate every ~15 minutes from civil dawn to
 * civil dusk with exactly the resting plate's renderer and treatment (live.ts keyframe(), lean
 * and at two pixels per cell), nearest the present first. The control enables as soon as two
 * keyframes bracket now and widens as the rest arrive (the inked part of the curve). While
 * dragging, the two keyframes either side of the slider's time are stacked over the live plate,
 * the upper one at the fraction between them: an exact linear dissolve, contours included.
 *
 * While the slider is in use the ambient drift is held, and so is the two-minute light clock
 * (lightState.scrub); letting go hands the plate and the caption back to it.
 */
import type { Layer } from "./layer";
import { lightState, now } from "./light-state";
import { keyframe, parsePlate, showSky } from "./live";
import { dayWindow, localClock, moonPosition, NIGHT_ALT, skyAt, skyCaptionAt, skyPhrase, sunPosition, type DayWindow, type Sky } from "../render/sun";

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
/** The sky chart, in its own units: centre, the horizon's radius, and the width of the band
 * outside it where a body below the horizon is shown (60° down and beyond is its outer edge). */
const C = 40;
const R = 31;
const BELOW = 6.5;
const RAD = Math.PI / 180;
/** Where a body at this bearing and height stands on the chart (north up, east right). */
const spot = (az: number, alt: number): [number, number] => {
  const r = alt >= 0 ? R * (1 - alt / 90) : R + Math.min(1, -alt / 60) * BELOW;
  return [C + r * Math.sin(az * RAD), C - r * Math.cos(az * RAD)];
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
const easeInOut = (p: number) => (p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2);
const smooth = (a: number, b: number, x: number) => {
  const u = clamp((x - a) / (b - a), 0, 1);
  return u * u * (3 - 2 * u);
};

export function createSunSlider(host: SliderHost): SunSlider {
  const { fig, reduce } = host;
  const chartEl = fig.querySelector<HTMLElement>('[data-t="chart"]');
  const timeEl = fig.querySelector<HTMLElement>('[data-t="time"]');
  const textEl = fig.querySelector<HTMLElement>('[data-t="sky"]');
  const nowEl = fig.querySelector<HTMLButtonElement>('[data-t="now"]');
  if (!chartEl || !timeEl || !textEl || !nowEl) return { setLayer() {} };
  const text: HTMLElement = textEl;
  const nowBtn: HTMLButtonElement = nowEl;

  // ── The sky chart ─────────────────────────────────────────────────────
  const chart = svgEl("svg", { viewBox: `0 0 ${2 * C} ${2 * C}`, focusable: "false" });
  const circle = (cls: string, r: number) => svgEl("circle", { class: cls, cx: String(C), cy: String(C), r: String(r) });
  const nightDisc = circle("night", R);
  const sunPath = svgEl("path", { class: "sun-path" });
  const moonPath = svgEl("path", { class: "moon-path" });
  // East, south and west as ticks inside the rim; north by its letter, inside it too.
  const points = svgEl("path", { class: "points", d: `M${C + R} ${C}h-3M${C} ${C + R}v-3M${C - R} ${C}h3` });
  const north = svgEl("text", { class: "north", x: String(C), y: String(C - R + 9), "text-anchor": "middle" });
  north.textContent = "N";
  const sun = svgEl("circle", { class: "sun", r: "4.5" });
  const moon = svgEl("g", { class: "moon" });
  const moonLit = svgEl("path", { class: "lit" });
  moon.append(svgEl("circle", { class: "disc", r: "4.25" }), moonLit);
  chart.append(circle("dome", R), nightDisc, sunPath, moonPath, points, circle("rim", R), north, moon, sun);
  chartEl.append(chart);

  // ── The time ruler ────────────────────────────────────────────────────
  const dial = document.createElement("span");
  dial.className = "terrain__ruler";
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
  const bar = svgEl("svg", { class: "terrain__ruler-bar", viewBox: "0 0 1000 10", preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false" });
  const veilL = el("terrain__ruler-veil");
  const veilR = el("terrain__ruler-veil is-end");
  const ticks = svgEl("svg", { class: "terrain__ruler-ticks", viewBox: "0 0 1000 6", preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false" });
  const tickPath = svgEl("path");
  ticks.append(tickPath);
  const hours = el("terrain__ruler-hours");
  const nowMark = el("terrain__ruler-now");
  const handle = el("terrain__ruler-handle");
  dial.append(bar, veilL, veilR, ticks, hours, nowMark, handle);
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

  /** "idle" | "drag" (pointer held) | "keys" (set, by the keyboard or a finished drag, and held
   * there) | "return" (easing back to now). */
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
  /** The day sampled every five minutes: where the sun and moon stand, and how high. */
  interface Sample {
    x: number;
    y: number;
    alt: number;
    mx: number;
    my: number;
    malt: number;
  }
  let day: Sample[] = [];
  const readyFrom = () => frames[lo]?.t ?? 0;
  const readyTo = () => frames[hi]?.t ?? 0;
  const enabled = () => !!layer && hi > lo && !fig.classList.contains("terrain--exploring");
  const instant = () => reduce.matches;

  new IntersectionObserver((e) => (onScreen = e[e.length - 1].isIntersecting)).observe(fig);

  // ── The day's plot ────────────────────────────────────────────────────
  const at = (p: Sample[], pick: (q: Sample) => [number, number], on: (i: number) => boolean) => {
    let d = "";
    let open = false;
    for (let i = 0; i < p.length; i++) {
      const draw = on(i) || (i > 0 && on(i - 1)) || (i < p.length - 1 && on(i + 1));
      if (draw) {
        const [x, y] = pick(p[i]);
        d += `${open ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`;
      }
      open = draw;
    }
    return d;
  };
  const sunXY = (q: Sample): [number, number] => [q.x, q.y];
  const moonXY = (q: Sample): [number, number] => [q.mx, q.my];

  function drawPlot() {
    if (!win) return;
    const n = Math.round(span() / (5 * MIN));
    day = Array.from({ length: n + 1 }, (_, i) => {
      const when = new Date(from + (i / n) * span());
      const sp = sunPosition(when, lat, lon);
      const mp = moonPosition(when, lat, lon);
      const [x, y] = spot(sp.azimuth, sp.altitude);
      const [mx, my] = spot(mp.azimuth, mp.altitude);
      return { x, y, alt: sp.altitude, mx, my, malt: mp.altitude };
    });
    // The chart: each body's path across the sky while it is up.
    sunPath.setAttribute("d", at(day, sunXY, (i) => day[i].alt >= 0));
    moonPath.setAttribute("d", at(day, moonXY, (i) => day[i].malt >= 0));
    // The ruler: the day as bands of night, civil twilight and daylight.
    const kind = (a: number) => (a >= 0 ? "day" : a > NIGHT_ALT ? "dusk" : "night");
    const bands: SVGElement[] = [];
    for (let i = 0, a = 0; i <= n; i++) {
      if (i < n && kind(day[i].alt) === kind(day[a].alt)) continue;
      const x0 = (a / n) * 1000;
      bands.push(svgEl("rect", { class: kind(day[a].alt), x: x0.toFixed(1), y: "0", width: ((i / n) * 1000 - x0 + 0.5).toFixed(1), height: "10" }));
      a = i;
    }
    bar.replaceChildren(...bands);
    // A tick at each whole local hour, longer every six, with the hour under those.
    let tk = "";
    const labels: HTMLElement[] = [];
    const mm = Number(localClock(new Date(from), tz).slice(3));
    for (let t = from + ((60 - mm) % 60) * MIN - (from % MIN); t <= to; t += 60 * MIN) {
      const h = Number(localClock(new Date(t), tz).slice(0, 2));
      const x = u(t);
      tk += `M${(x * 1000).toFixed(1)} 0v${h % 6 === 0 ? 6 : 3}`;
      if (h % 6 || x < 0.03 || x > 0.97) continue;
      const l = document.createElement("span");
      l.textContent = String(h).padStart(2, "0");
      l.style.left = `${(x * 100).toFixed(2)}%`;
      labels.push(l);
    }
    tickPath.setAttribute("d", tk);
    hours.replaceChildren(...labels);
  }

  /** The hours not yet drawn for dragging are veiled; the veil draws back as they arrive. */
  function drawReady() {
    const on = hi > lo && !!win;
    veilL.style.width = `${((on ? u(readyFrom()) : 1) * 100).toFixed(2)}%`;
    veilR.style.width = `${((on ? 1 - u(readyTo()) : 0) * 100).toFixed(2)}%`;
    dial.setAttribute("aria-disabled", String(!enabled()));
    dial.classList.toggle("is-ready", enabled());
  }

  // ── Readout ───────────────────────────────────────────────────────────
  let lastLabel = "";
  let lastPhase = "";
  function placeSun(t: number) {
    if (!win) return;
    const sky = skyAt(new Date(t), lat, lon);
    const [x, y] = spot(sky.sun.azimuth, sky.sun.altitude);
    const [mx, my] = spot(sky.moon.azimuth, sky.moon.altitude);
    sun.setAttribute("cx", x.toFixed(2));
    sun.setAttribute("cy", y.toFixed(2));
    sun.classList.toggle("is-down", sky.sun.altitude < 0);
    moon.setAttribute("transform", `translate(${mx.toFixed(2)} ${my.toFixed(2)})`);
    moon.classList.toggle("is-down", sky.moon.altitude <= 0);
    nightDisc.style.opacity = sky.night.toFixed(3);
    chart.classList.toggle("is-night", sky.night > 0.5);
    handle.style.left = `${(u(t) * 100).toFixed(3)}%`;
    // The phase: the lit limb on the right while waxing (as seen from the north).
    const f = Math.round(sky.moon.fraction * 20) / 20;
    const waxing = moonPosition(new Date(t + 6 * 60 * MIN), lat, lon).fraction > sky.moon.fraction;
    const key = `${f}${waxing}`;
    if (key !== lastPhase) {
      lastPhase = key;
      const r = 4.25;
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

  /** Both instruments show only while there is a day to show. */
  const off = (v: boolean) => {
    chartEl.classList.toggle("is-on", !v);
    timeEl.classList.toggle("is-on", !v);
  };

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
      shown = tween.from + (tween.to - tween.from) * easeInOut(p);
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
    nowBtn.hidden = false;
    return true;
  }

  function aim(t: number) {
    target = clamp(t, readyFrom(), readyTo());
    kick();
  }

  /** Back to now: ease there, dissolving into the live plate. */
  function release() {
    if (mode !== "drag" && mode !== "keys") return;
    const back = clamp(nowMs(), from, to);
    const dist = Math.abs(back - shown) / span();
    mode = "return";
    tween = { from: shown, to: back, t0: performance.now(), dur: 520 + 760 * Math.sqrt(dist), a0: alpha };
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
    nowBtn.hidden = true;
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
  /** The ruler is the day laid out left to right: a press or a drag sets the time under the
   * pointer, and it stays there when let go. */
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
    if (mode === "drag") mode = "keys"; // held at that time until sent back to now
  };
  for (const ev of ["pointerup", "pointercancel", "lostpointercapture"] as const) dial.addEventListener(ev, up);
  nowBtn.addEventListener("click", () => {
    release();
    if (document.activeElement === nowBtn) dial.focus({ preventScroll: true });
  });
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
