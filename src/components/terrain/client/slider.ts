/**
 * The sun slider (lazy chunk, loaded once the live plate is up): the sky line under the plate
 * becomes a small almanac plot of today's sun (the horizon as a hairline, the sun's altitude
 * through the day as a curve, dashed below the horizon through civil twilight) with the sun
 * riding it. Drag the sun, or use the arrow keys, and the plate is lit for that time of day; let
 * go and it eases back to now and dissolves into the live plate.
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
import { dayWindow, localClock, NIGHT_ALT, skyAt, skyCaptionAt, skyPhrase, sunPosition, type DayWindow, type Sky } from "../render/sun";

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
/** Keyframe spacing (the actual step divides the day evenly, close to this). */
const STEP_MS = 15 * MIN;
/** Keyframe resolution: pixels per grid cell (the resting plate uses 3). */
const SCALE = 2;
/** Keyframes kept parsed into SVG elements at once (the markup of all of them is kept). */
const PARSED = 6;
/** Keyboard steps. */
const KEY_STEP = 10 * MIN;
const PAGE_STEP = 60 * MIN;
/** Curve geometry, in the plot's own units (its height is its CSS height in px). */
const W = 1000;
const H = 20;
const PAD = 3;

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
  dial.setAttribute("aria-orientation", "horizontal");
  dial.title = "Drag the sun to light the plate at another time today";
  const plot = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false" });
  plot.setAttribute("class", "terrain__dial-plot");
  const clipId = `terrain-ready-${Math.random().toString(36).slice(2, 8)}`;
  const clipRect = svgEl("rect", { x: "0", y: "-10", width: "0", height: String(H + 20) });
  const defs = svgEl("defs");
  const clip = svgEl("clipPath", { id: clipId });
  clip.append(clipRect);
  defs.append(clip);
  const horizon = svgEl("path", { class: "hz" });
  const ticks = svgEl("path", { class: "tk" });
  const dayBase = svgEl("path", { class: "day" });
  const twiBase = svgEl("path", { class: "twi" });
  const ready = svgEl("g", { class: "ready", "clip-path": `url(#${clipId})` });
  const dayInk = svgEl("path", { class: "day" });
  const twiInk = svgEl("path", { class: "twi" });
  ready.append(dayInk, twiInk);
  const nowTick = svgEl("path", { class: "now" });
  plot.append(defs, horizon, ticks, dayBase, twiBase, ready, nowTick);
  const sun = document.createElement("span");
  sun.className = "terrain__dial-sun";
  sun.setAttribute("aria-hidden", "true");
  const track = document.createElement("span");
  track.className = "terrain__dial-track";
  track.append(plot, sun);
  dial.append(track);
  row.append(dial);

  // ── State ─────────────────────────────────────────────────────────────
  let layer: Layer | null = null;
  let win: DayWindow | null = null;
  let frames: Frame[] = [];
  let step = STEP_MS;
  let lo = 0;
  let hi = -1; // ready keyframes: a contiguous run lo…hi around now
  let gen = 0;
  let tz = "UTC";
  let lat = 0;
  let lon = 0;
  let peak = 60;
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
  const span = () => (win ? win.dusk - win.dawn : 1);
  const u = (t: number) => (win ? clamp((t - win.dawn) / span(), 0, 1) : 0);
  const altY = (alt: number) => PAD + ((peak - alt) / (peak - NIGHT_ALT)) * (H - 2 * PAD);
  const readyFrom = () => frames[lo]?.t ?? 0;
  const readyTo = () => frames[hi]?.t ?? 0;
  const enabled = () => !!layer && hi > lo && !fig.classList.contains("terrain--exploring");
  const instant = () => reduce.matches;

  new IntersectionObserver((e) => (onScreen = e[e.length - 1].isIntersecting)).observe(fig);

  // ── The day's plot ────────────────────────────────────────────────────
  function drawPlot() {
    if (!win) return;
    const pts: { x: number; y: number; alt: number }[] = [];
    const n = Math.max(24, Math.round(span() / (5 * MIN)));
    for (let i = 0; i <= n; i++) {
      const t = win.dawn + (i / n) * span();
      const alt = sunPosition(new Date(t), lat, lon).altitude;
      pts.push({ x: (i / n) * W, y: altY(alt), alt });
    }
    let day = "";
    let twi = "";
    let prevUp: boolean | null = null;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const up = p.alt >= 0;
      const seg = `${p.x.toFixed(1)} ${p.y.toFixed(2)}`;
      if (up !== prevUp && i > 0) {
        // Close the run at this point too, so day and twilight meet on the horizon.
        if (up) twi += `L${seg}`;
        else day += `L${seg}`;
        if (up) day += `M${seg}`;
        else twi += `M${seg}`;
      } else if (up) day += (day ? "L" : "M") + seg;
      else twi += (twi ? "L" : "M") + seg;
      prevUp = up;
    }
    for (const p of [dayBase, dayInk]) p.setAttribute("d", day);
    for (const p of [twiBase, twiInk]) p.setAttribute("d", twi);
    const y0 = altY(0).toFixed(2);
    horizon.setAttribute("d", `M0 ${y0}H${W}`);
    // A small tick on the horizon at each whole local hour.
    let tk = "";
    const mm = Number(localClock(new Date(win.dawn), tz).slice(3));
    let t = win.dawn + ((60 - mm) % 60) * MIN - (win.dawn % MIN);
    for (; t <= win.dusk; t += 60 * MIN) tk += `M${(u(t) * W).toFixed(1)} ${y0}v3`;
    ticks.setAttribute("d", tk);
  }

  function drawReady() {
    const a = hi >= lo ? u(readyFrom()) * W : 0;
    const b = hi >= lo ? u(readyTo()) * W : 0;
    clipRect.setAttribute("x", a.toFixed(1));
    clipRect.setAttribute("width", Math.max(0, b - a).toFixed(1));
    dial.setAttribute("aria-disabled", String(!enabled()));
    dial.classList.toggle("is-ready", enabled());
  }

  // ── Readout ───────────────────────────────────────────────────────────
  let lastLabel = "";
  function placeSun(t: number) {
    if (!win) return;
    const sky = skyAt(new Date(t), lat, lon);
    const alt = clamp(sky.sun.altitude, NIGHT_ALT, 90);
    sun.style.left = `${(u(t) * 100).toFixed(3)}%`;
    sun.style.top = `${altY(alt).toFixed(2)}px`;
    sun.classList.toggle("is-down", sky.sun.altitude < 0);
    if (mode === "idle") return;
    // The slider's day ends at civil dusk exactly: read it as the sun there, not the moon.
    if (sky.sun.altitude <= NIGHT_ALT) sky.sun = { ...sky.sun, altitude: NIGHT_ALT + 1e-6 };
    const time = localClock(sky.at, tz);
    const label = skyCaptionAt(sky, time);
    if (label !== lastLabel) {
      text.textContent = lastLabel = label;
      dial.setAttribute("aria-valuenow", String(Math.round((t - win.dawn) / MIN)));
      dial.setAttribute("aria-valuetext", skyPhrase(sky, time));
    }
  }

  function restingValue() {
    if (!win || !layer) return;
    const t = clamp(nowMs(), win.dawn, win.dusk);
    const sky = skyAt(now(), lat, lon);
    dial.setAttribute("aria-valuemin", "0");
    dial.setAttribute("aria-valuemax", String(Math.round(span() / MIN)));
    dial.setAttribute("aria-valuenow", String(Math.round((t - win.dawn) / MIN)));
    dial.setAttribute("aria-valuetext", `Now: ${skyPhrase(sky, localClock(sky.at, tz))}`);
    nowTick.setAttribute("d", `M${(u(t) * W).toFixed(1)} ${(altY(0) - 4).toFixed(2)}v8`);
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
    const c = clamp(Math.floor((clamp(nowMs(), win!.dawn, win!.dusk) - win!.dawn) / step), 0, n - 1);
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
    peak = Math.max(win.peak, 6);
    const n = Math.max(2, Math.round(span() / STEP_MS));
    step = span() / n;
    frames = Array.from({ length: n + 1 }, (_, i) => {
      const t = Math.round(win!.dawn + i * step);
      return { t, sky: skyAt(new Date(t), lat, lon), markup: null, el: null, used: 0, img: null };
    });
    localClock(new Date(), tz); // warm the zone's formatter before anyone drags
    drawPlot();
    shown = target = clamp(nowMs(), win.dawn, win.dusk);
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
    const p = clamp((t - frames[lo].t) / step + lo, lo, hi);
    const k = Math.min(Math.floor(p), hi - 1);
    const f = clamp(p - k, 0, 1);
    const a = frames[k];
    const b = frames[k + 1];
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
      shown = clamp(nowMs(), win!.dawn, win!.dusk);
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
    const to = clamp(nowMs(), win!.dawn, win!.dusk);
    const dist = Math.abs(to - shown) / span();
    mode = "return";
    tween = { from: shown, to, t0: performance.now(), dur: 520 + 760 * Math.sqrt(dist), a0: alpha };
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
      shown = target = clamp(nowMs(), win?.dawn ?? 0, win?.dusk ?? 0);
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
  const timeAt = (clientX: number) => {
    const r = track.getBoundingClientRect();
    return win!.dawn + clamp((clientX - r.left) / r.width, 0, 1) * span();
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
    aim(timeAt(e.clientX));
  });
  dial.addEventListener("pointermove", (e) => {
    if (mode !== "drag" || e.pointerId !== pointer) return;
    if (e.pointerType === "mouse" && e.buttons === 0) return up(e); // released where we missed it
    aim(timeAt(e.clientX));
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
    const base = mode === "idle" || mode === "return" ? clamp(nowMs(), win?.dawn ?? 0, win?.dusk ?? 0) : target;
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
