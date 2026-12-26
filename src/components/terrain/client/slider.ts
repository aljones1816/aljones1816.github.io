/**
 * The sun and moon dial (lazy chunk, loaded once the live plate is up): at the right of the
 * caption, a
 * small oval of the sky over the place, seen facing south. It is the celestial sphere projected
 * flat (east on the left, up at the top), so the horizon is the line through its middle and each
 * body stands at its real bearing and height: the sun's path through the 24 hours around solar
 * noon is a closed oval, over the top by day and under the ground by night, sitting high in
 * summer and low in winter; the moon's track is drawn the same way, above the horizon and below
 * it, with its phase. Hour ticks mark the sun's path, the daylight above the horizon is a pale
 * field that fills in darker up to the hour shown, and sunrise and sunset are given by the
 * clock where the path meets the horizon. Drag around the dial, or use the arrow keys, and the
 * plate is lit for that time; let go and it eases back to now and dissolves into the live plate.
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
/** The dial, in CSS px: its box, the horizon's centre and the sphere's half-axes (an oval: the
 * vertical is drawn at 0.6 of the horizontal so it sits in the caption's two lines). */
const DW = 164;
const DH = 60;
const CX = DW / 2;
const CY = DH / 2;
const RX = 44;
const RY = 26;
const RAD = Math.PI / 180;
/** Where a body at this bearing and height stands on the dial (facing south: east is left). */
const spot = (az: number, alt: number): [number, number] => [CX - RX * Math.cos(alt * RAD) * Math.sin(az * RAD), CY - RY * Math.sin(alt * RAD)];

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
  const row = fig.querySelector<HTMLElement>('[data-t="sky-row"]');
  const textEl = fig.querySelector<HTMLElement>('[data-t="sky"]');
  if (!row || !textEl) return { setLayer() {} };
  const text: HTMLElement = textEl;

  // ── Control ───────────────────────────────────────────────────────────
  const dial = document.createElement("span");
  dial.className = "terrain__dial";
  dial.setAttribute("role", "slider");
  dial.tabIndex = 0;
  dial.setAttribute("aria-label", "Time of day lighting the plate");
  dial.setAttribute("aria-disabled", "true");
  dial.title = "Drag the sun around the dial to light the plate at another time today";
  const plot = svgEl("svg", { viewBox: `0 0 ${DW} ${DH}`, "aria-hidden": "true", focusable: "false" });
  plot.setAttribute("class", "terrain__dial-plot");
  // The daylight above the horizon: pale for the whole day, darker for the hours up to the sun.
  const pastId = `terrain-past-${Math.random().toString(36).slice(2, 8)}`;
  const pastRect = svgEl("rect", { x: "0", y: "0", width: "0", height: String(DH) });
  const pastClip = svgEl("clipPath", { id: pastId });
  pastClip.append(pastRect);
  const defs = svgEl("defs");
  defs.append(pastClip);
  // The sphere: its rim, the ground under the horizon as a faint tint, the horizon itself.
  const ground = svgEl("path", { class: "ground", d: `M${CX - RX} ${CY}A${RX} ${RY} 0 0 0 ${CX + RX} ${CY}Z` });
  const rim = svgEl("ellipse", { class: "rim", cx: String(CX), cy: String(CY), rx: String(RX), ry: String(RY) });
  const horizon = svgEl("path", { class: "hz", d: `M${CX - RX - 5} ${CY}H${CX + RX + 5}` });
  const field = svgEl("path", { class: "sky" });
  const fieldPast = svgEl("path", { class: "sky past", "clip-path": `url(#${pastId})` });
  // The sun's path (the whole day in survey rule, twilight dashed), its hour ticks, and the part
  // already lit for dragging in ink.
  const orbit = svgEl("path", { class: "orbit" });
  const twilight = svgEl("path", { class: "twi" });
  const ticks = svgEl("path", { class: "tk" });
  const readyPath = svgEl("path", { class: "ready" });
  const nowTick = svgEl("path", { class: "now" });
  // The moon's track: dotted, inked for the hours it lights the plate.
  const moonBase = svgEl("path", { class: "moon" });
  const moonInk = svgEl("path", { class: "moon lit" });
  plot.append(defs, ground, field, fieldPast, rim, horizon, moonBase, moonInk, orbit, ticks, readyPath, twilight, nowTick);
  const span_ = (cls: string) => {
    const e = document.createElement("span");
    e.className = cls;
    e.setAttribute("aria-hidden", "true");
    return e;
  };
  const stem = span_("terrain__dial-stem");
  const sun = span_("terrain__dial-sun");
  const moon = span_("terrain__dial-moon");
  const moonSvg = svgEl("svg", { viewBox: "0 0 11 11", focusable: "false" });
  const moonLit = svgEl("path", { class: "lit" });
  moonSvg.append(svgEl("circle", { cx: "5.5", cy: "5.5", r: "4.75" }), moonLit);
  moon.append(moonSvg);
  const riseLabel = span_("terrain__dial-hour is-rise");
  const setLabel = span_("terrain__dial-hour is-set");
  const track = document.createElement("span");
  track.className = "terrain__dial-track";
  track.append(plot, riseLabel, setLabel, stem, moon, sun);
  dial.append(track);
  row.append(dial);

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
  /** The day sampled every five minutes: where the sun and moon stand, and how high. */
  interface Sample {
    x: number;
    y: number;
    alt: number;
    mx: number;
    my: number;
    malt: number;
    /** Bearing of the sun's spot from the centre of its path: what a pointer is matched to. */
    a: number;
  }
  let day: Sample[] = [];
  /** Centre of the sun's path on the dial. */
  let ey = CY;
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
      return { x, y, alt: sp.altitude, mx, my, malt: mp.altitude, a: 0 };
    });
    ey = (Math.min(...day.map((q) => q.y)) + Math.max(...day.map((q) => q.y))) / 2;
    for (const q of day) q.a = Math.atan2(q.y - ey, q.x - CX);
    orbit.setAttribute("d", at(day, sunXY, () => true));
    twilight.setAttribute("d", at(day, sunXY, (i) => day[i].alt < 0 && day[i].alt > NIGHT_ALT));
    moonBase.setAttribute("d", at(day, moonXY, () => true));
    moonInk.setAttribute("d", at(day, moonXY, (i) => day[i].malt > 0 && day[i].alt <= NIGHT_ALT));
    const up = day.filter((q) => q.alt >= 0);
    const area = up.length > 1 ? `M${up[0].x.toFixed(1)} ${CY}` + up.map((q) => `L${q.x.toFixed(1)} ${q.y.toFixed(1)}`).join("") + `L${up[up.length - 1].x.toFixed(1)} ${CY}Z` : "";
    field.setAttribute("d", area);
    fieldPast.setAttribute("d", area);
    // Sunrise and sunset: where the path crosses the horizon (between two 5-minute samples).
    let rise: number | null = null;
    let set: number | null = null;
    for (let i = 1; i <= n; i++) {
      const a = day[i - 1].alt;
      const b = day[i].alt;
      if (a < 0 === b < 0) continue;
      const f = (i - 1 + a / (a - b)) / n;
      if (b >= 0) rise ??= f;
      else set = f;
    }
    const hour = (el: HTMLElement, f: number | null) => {
      el.hidden = f === null;
      if (f !== null) el.textContent = localClock(new Date(from + f * span()), tz);
    };
    hour(riseLabel, rise);
    hour(setLabel, set);
    // A tick across the sun's path at each whole local hour, longer every six.
    let tk = "";
    const mm = Number(localClock(new Date(from), tz).slice(3));
    for (let t = from + ((60 - mm) % 60) * MIN - (from % MIN); t < to; t += 60 * MIN) {
      const sp = sunPosition(new Date(t), lat, lon);
      const [x, y] = spot(sp.azimuth, sp.altitude);
      const len = Number(localClock(new Date(t), tz).slice(0, 2)) % 6 === 0 ? 4 : 2;
      const d = Math.hypot(x - CX, y - ey) || 1;
      tk += `M${x.toFixed(1)} ${y.toFixed(1)}l${(((CX - x) / d) * len).toFixed(1)} ${(((ey - y) / d) * len).toFixed(1)}`;
    }
    ticks.setAttribute("d", tk);
  }

  function drawReady() {
    const n = day.length - 1;
    const a = hi > lo && n > 0 ? Math.ceil(u(readyFrom()) * n) : 0;
    const b = hi > lo && n > 0 ? Math.floor(u(readyTo()) * n) : -1;
    readyPath.setAttribute("d", at(day.slice(a, b + 1), sunXY, () => true));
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
    const night = sky.sun.altitude <= NIGHT_ALT;
    const moonUp = sky.moon.altitude > 0;
    sun.style.left = `${x.toFixed(2)}px`;
    sun.style.top = `${y.toFixed(2)}px`;
    sun.classList.toggle("is-down", sky.sun.altitude < 0);
    moon.style.left = `${mx.toFixed(2)}px`;
    moon.style.top = `${my.toFixed(2)}px`;
    moon.classList.toggle("is-down", !moonUp);
    // Whichever lights the plate carries the ring and the plumb line to the horizon.
    const byMoon = night && moonUp;
    sun.classList.toggle("is-lead", !byMoon);
    moon.classList.toggle("is-lead", byMoon);
    dial.classList.toggle("is-night", night);
    const [lx, ly] = byMoon ? [mx, my] : [x, y];
    stem.style.left = `${lx.toFixed(2)}px`;
    stem.style.top = `${Math.min(ly, CY).toFixed(2)}px`;
    stem.style.height = `${Math.abs(CY - ly).toFixed(2)}px`;
    // The sun crosses the sky from the left (east): the daylight behind it is the day so far.
    pastRect.setAttribute("width", (sky.sun.altitude >= 0 ? x : t > win.noon ? DW : 0).toFixed(1));
    {
      // The phase: the lit limb on the right while waxing (as seen from the north), drawn over
      // the dark disc.
      const f = Math.round(sky.moon.fraction * 20) / 20;
      const waxing = moonPosition(new Date(t + 6 * 60 * MIN), lat, lon).fraction > sky.moon.fraction;
      const key = `${f}${waxing}`;
      if (key !== lastPhase) {
        lastPhase = key;
        const r = 4.75;
        const rx = (r * Math.abs(1 - 2 * f)).toFixed(2);
        moonLit.setAttribute("d", `M5.5 ${5.5 - r}A${r} ${r} 0 0 1 5.5 ${5.5 + r}A${rx} ${r} 0 0 ${f < 0.5 ? 0 : 1} 5.5 ${5.5 - r}Z`);
        moonLit.setAttribute("transform", waxing ? "" : "matrix(-1 0 0 1 11 0)");
      }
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
    const sp = sunPosition(new Date(t), lat, lon);
    const [x, y] = spot(sp.azimuth, sp.altitude);
    const d = Math.hypot(x - CX, y - ey) || 1;
    const [nx, ny] = [((x - CX) / d) * 4, ((y - ey) / d) * 4];
    nowTick.setAttribute("d", `M${(x - nx).toFixed(1)} ${(y - ny).toFixed(1)}L${(x + nx).toFixed(1)} ${(y + ny).toFixed(1)}`);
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
        if (hi < lo) dial.hidden = true;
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
    dial.classList.remove("is-on");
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
    dial.hidden = false;
    dial.classList.add("is-on");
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
    dial.classList.add("is-active");
    fig.classList.add("terrain--scrubbing");
    return true;
  }

  function aim(t: number) {
    target = clamp(t, readyFrom(), readyTo());
    kick();
  }

  /** Let go: ease back to now, dissolving into the live plate. */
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
  /** The time whose sun stands nearest the pointer's bearing around the dial. The span's two
   * ends meet at the bottom (solar midnight): a drag across that seam stops at the end it came
   * from rather than running the whole day backwards. */
  const timeAt = (e: PointerEvent) => {
    const r = plot.getBoundingClientRect();
    const a = Math.atan2(((e.clientY - r.top) / r.height) * DH - ey, ((e.clientX - r.left) / r.width) * DW - CX);
    const gap = (b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
    const n = day.length - 1;
    let k = 0;
    for (let i = 1; i <= n; i++) if (gap(day[i].a) < gap(day[k].a)) k = i;
    // Between that sample and its nearer neighbour.
    const j = k === 0 ? 1 : k === n ? n - 1 : gap(day[k - 1].a) < gap(day[k + 1].a) ? k - 1 : k + 1;
    const ga = gap(day[k].a);
    const gb = gap(day[j].a);
    const f = ga + gb > 0 ? ga / (ga + gb) : 0;
    const t = from + ((k + (j - k) * f) / n) * span();
    return Math.abs(t - target) > span() / 2 ? (target > (from + to) / 2 ? to : from) : t;
  };

  let pointer: number | null = null;
  dial.addEventListener("pointerdown", (e) => {
    // A second finger while one drags is ignored; a press that lost its release is replaced.
    if (e.button !== 0 || (pointer !== null && pointer !== e.pointerId && dial.hasPointerCapture(pointer))) return;
    if (!begin("drag")) return;
    e.preventDefault();
    dial.focus({ preventScroll: true });
    pointer = e.pointerId;
    try {
      dial.setPointerCapture(e.pointerId);
    } catch {
      /* not a live pointer (synthetic): moves over the control still count */
    }
    target = shown;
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
