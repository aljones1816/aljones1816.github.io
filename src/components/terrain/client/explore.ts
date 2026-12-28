/**
 * Exploration (SPEC §6.6 states B and C, lazy chunk).
 *
 * Entered only through the Explore control, so touch scrolling is never captured at rest.
 * Inside: a survey point with a crosshair, an oxide leader and a mono readout (bilinear
 * elevation from elevation.bin, lat/lon from the manifest's fit), restrained pan and zoom
 * clamped to the grid, keyboard control with a polite live readout, and the way into relief.
 */
import type { Layer } from "./layer";
import type { ReliefHandle } from "./relief";
import { loadElevation, sampleAt, type Elevation } from "./elevation";
import { currentOffset, ensurePlan, setCamera } from "./live";
import { clampCamera, formatLonLat, gridToLonLat, gridToView, viewToGrid, type Camera } from "./geom";

export interface ExploreCtx {
  fig: HTMLElement;
  plate: HTMLElement;
  art: HTMLElement;
  exploreBtn: HTMLButtonElement;
  reduce: MediaQueryList;
  getLayer(): Layer;
  ensureLive(l: Layer): Promise<boolean>;
  stopAmbient(l: Layer): void;
  resumeAmbient(): void;
  announce(msg: string): void;
  restoreLabel(): void;
}

export interface Explorer {
  readonly active: boolean;
  enter(): Promise<void>;
  exit(): void;
  setLayer(l: Layer): void;
}

const MAX_ZOOM = 4;

/** Explore can zoom out past the resting frame to the study's whole grid (the frame is a crop:
 * the context, and the survey grid, live here). Zoom 1 = the frame. */
function minZoom(s: { view: { w: number; h: number }; cols: number; rows: number }): number {
  return Math.min(1, s.view.w / Math.min(s.cols, (s.rows * s.view.w) / s.view.h));
}
const VE_STEPS = [1, 2, 4, 8, 16]; // 16× only where the manifest allows it (very low relief)

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls: string,
  attrs: Record<string, string> = {},
  text = "",
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = cls;
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (text) el.textContent = text;
  return el;
}

export function createExplorer(ctx: ExploreCtx): Explorer {
  const { fig, plate, art, exploreBtn, reduce } = ctx;
  const coarse = matchMedia("(pointer: coarse)").matches;
  const exploreLabel = exploreBtn.querySelector<HTMLElement>('[data-t="explore-label"]')!;
  const restLabel = exploreLabel.textContent ?? "Explore";
  let active = false;
  let layer = ctx.getLayer();
  let cam: Camera = { ...layer.study.view };
  let canMove = false;
  let elev: Elevation | null = null;
  let elevFailed = false;
  let sx = 0;
  let sy = 0;
  let showPoint = true;
  let mode: "contour" | "relief" = "contour";
  let relief: ReliefHandle | null = null;
  let ve = 2;
  let camAnim = 0;

  // ── Overlay UI ────────────────────────────────────────────────────────
  const ui = h("div", "tx-ui");
  ui.hidden = true;
  const modes = h("div", "tx-bar tx-modes", { role: "group", "aria-label": "View" });
  const contourBtn = h("button", "tx-btn", { type: "button", "aria-pressed": "true" }, "Contours");
  const reliefBtn = h("button", "tx-btn", { type: "button", "aria-pressed": "false" }, "Relief");
  modes.append(contourBtn, reliefBtn);
  const veBar = h("div", "tx-bar tx-ve", { role: "group", "aria-label": "Vertical exaggeration" });
  veBar.hidden = true;
  const zoomBar = h("div", "tx-bar tx-zoom", { role: "group", "aria-label": "Zoom" });
  const zoomOut = h("button", "tx-btn tx-sq", { type: "button", "aria-label": "Zoom out" }, "−");
  const zoomIn = h("button", "tx-btn tx-sq", { type: "button", "aria-label": "Zoom in" }, "+");
  zoomBar.append(zoomOut, zoomIn);
  const scale = h("div", "tx-scale", { "aria-hidden": "true" });
  const scaleBar = h("i", "");
  const scaleText = h("span", "");
  scale.append(scaleBar, scaleText);
  const hint = h("p", "tx-hint", { "aria-hidden": "true" });
  // The trailing clauses (in .tx-more) drop on narrow plates, so the hint stays on one line.
  const setHint = (lead: string, more = "") => {
    hint.replaceChildren(lead);
    if (more) hint.append(h("span", "tx-more", {}, more));
  };
  const contourHint = () =>
    coarse ? setHint("Touch to survey", " · pinch to zoom") : setHint("Hover to survey", " · drag to pan · scroll to zoom");
  contourHint();
  const leader = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  leader.setAttribute("class", "tx-leader");
  leader.setAttribute("aria-hidden", "true");
  const leaderPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
  leader.append(leaderPath);
  const cross = h("span", "tx-cross", { "aria-hidden": "true" });
  cross.innerHTML =
    '<svg viewBox="-10 -10 20 20"><path d="M-10 0H-3.5M3.5 0H10M0 -10V-3.5M0 3.5V10"/><circle r="1.2" style="fill:currentColor;stroke:none"/></svg>';
  const read = h("div", "tx-read", { "aria-hidden": "true" });
  const l1 = h("b", "");
  const l2 = h("span", "");
  const l3 = h("span", "");
  read.append(l1, l2, l3);
  ui.append(leader, cross, read, modes, veBar, zoomBar, scale, hint);
  plate.append(ui);

  // ── Geometry ──────────────────────────────────────────────────────────
  const study = () => layer.study;
  const stageRect = () => layer.stage.getBoundingClientRect();

  function clientToGrid(cx: number, cy: number): [number, number] {
    const r = stageRect();
    const u = cam.x + ((cx - r.left) / r.width) * cam.w;
    const v = cam.y + ((cy - r.top) / r.height) * cam.h;
    return viewToGrid(study(), u, v);
  }

  /** The part of the camera rectangle actually visible in the plate (view space). */
  function visibleView(): Camera {
    const r = stageRect();
    const p = plate.getBoundingClientRect();
    const x0 = cam.x + ((Math.max(p.left, r.left) - r.left) / r.width) * cam.w;
    const x1 = cam.x + ((Math.min(p.right, r.right) - r.left) / r.width) * cam.w;
    const y0 = cam.y + ((Math.max(p.top, r.top) - r.top) / r.height) * cam.h;
    const y1 = cam.y + ((Math.min(p.bottom, r.bottom) - r.top) / r.height) * cam.h;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  function applyCam() {
    cam = clampCamera(study(), cam);
    setCamera(layer, cam);
    drawScale();
    drawSurvey();
    const z = study().view.w / cam.w;
    zoomIn.disabled = !canMove || z >= MAX_ZOOM - 1e-6;
    zoomOut.disabled = !canMove || z <= minZoom(study()) + 1e-6;
  }

  function animateCam(to: Camera, ms: number, done?: () => void) {
    cancelAnimationFrame(camAnim);
    const from = { ...cam };
    if (ms <= 0 || !layer.live) {
      cam = to;
      setCamera(layer, cam);
      done?.();
      return;
    }
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / ms);
      const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      cam = {
        x: from.x + (to.x - from.x) * e,
        y: from.y + (to.y - from.y) * e,
        w: from.w + (to.w - from.w) * e,
        h: from.h + (to.h - from.h) * e,
      };
      setCamera(layer, cam);
      if (k < 1) camAnim = requestAnimationFrame(step);
      else done?.();
    };
    camAnim = requestAnimationFrame(step);
  }

  function zoomAt(factor: number, cx: number, cy: number) {
    if (!canMove) return;
    const s = study();
    const r = stageRect();
    const z0 = s.view.w / cam.w;
    const z1 = Math.min(MAX_ZOOM, Math.max(minZoom(s), z0 * factor));
    if (Math.abs(z1 - z0) < 1e-6) return;
    const fx = (cx - r.left) / r.width;
    const fy = (cy - r.top) / r.height;
    const u = cam.x + fx * cam.w;
    const v = cam.y + fy * cam.h;
    const w = s.view.w / z1;
    const hh = s.view.h / z1;
    cam = { x: u - fx * w, y: v - fy * hh, w, h: hh };
    applyCam();
  }

  /** Zoom about the survey point if it is on screen, else about the plate centre. */
  function zoomStep(factor: number) {
    const [px, py] = pointOnScreen();
    const p = plate.getBoundingClientRect();
    if (px !== null && py !== null) zoomAt(factor, p.left + px, p.top + py);
    else zoomAt(factor, p.left + p.width / 2, p.top + p.height / 2);
  }

  // ── Survey point ──────────────────────────────────────────────────────
  function pointOnScreen(): [number | null, number | null] {
    const s = study();
    const [u, v] = gridToView(s, sx, sy);
    const r = stageRect();
    const p = plate.getBoundingClientRect();
    const px = r.left + ((u - cam.x) / cam.w) * r.width - p.left;
    const py = r.top + ((v - cam.y) / cam.h) * r.height - p.top;
    if (px < 0 || py < 0 || px > p.width || py > p.height) return [null, null];
    return [px, py];
  }

  function readout(): { lines: [string, string, string]; spoken: string } {
    const s = study();
    const near = Math.hypot(sx - s.marker[0], sy - s.marker[1]) < 0.75;
    const name = near && s.markerLabel ? s.markerLabel : "Survey point";
    const [lon, lat] = gridToLonLat(s, sx, sy);
    const where = formatLonLat(lon, lat, 3);
    let what: string;
    let said: string;
    if (!elev) {
      what = elevFailed ? "Elev. unavailable" : "Elev. —";
      said = elevFailed ? "elevation unavailable" : "elevation loading";
    } else {
      const r = sampleAt(elev, sx, sy);
      if (r.kind === "land") {
        what = `Elev. ${Math.round(r.m)} m`;
        said = `elevation ${Math.round(r.m)} metres`;
      } else if (r.kind === "water") {
        what = s.water ? "Water" : "No data";
        said = s.water ? "water, no land elevation" : "no data";
      } else {
        what = "Outside survey";
        said = "outside the survey area";
      }
    }
    const ns = lat >= 0 ? "north" : "south";
    const ew = lon >= 0 ? "east" : "west";
    return {
      lines: [name, where, what],
      spoken: `${name}: ${Math.abs(lat).toFixed(3)} ${ns}, ${Math.abs(lon).toFixed(3)} ${ew}, ${said}.`,
    };
  }

  function drawSurvey() {
    const [px, py] = pointOnScreen();
    const visible = active && mode === "contour" && showPoint && px !== null && py !== null;
    for (const el of [cross, read, leader] as Element[]) el.classList.toggle("is-on", visible);
    if (!visible) return;
    const { lines } = readout();
    l1.textContent = lines[0];
    l2.textContent = lines[1];
    l3.textContent = lines[2];
    cross.style.transform = `translate(${px}px, ${py}px)`;
    // Leader: a short diagonal, then a level run to the annotation; flips away from edges.
    const p = plate.getBoundingClientRect();
    const rw = read.offsetWidth;
    const rh = read.offsetHeight;
    // The side with room; on narrow plates, the side with more room.
    const roomR = p.width - 6 - (px! + 32);
    const roomL = px! - 32 - 6;
    const right = roomR >= rw || (roomL < rw && roomR >= roomL);
    const up = py! - 22 - rh / 2 > 6;
    const dx = right ? 1 : -1;
    const dy = up ? -1 : 1;
    const ex = px! + dx * 22;
    const ey = py! + dy * 16;
    leaderPath.setAttribute("d", `M${px! + dx * 4} ${py! + dy * 3}L${ex} ${ey}H${ex + dx * 8}`);
    const lx0 = right ? ex + 11 : ex - 11 - rw;
    const lx = Math.min(Math.max(lx0, 4), p.width - rw - 4);
    // If keeping it inside the plate slid it over the crosshair, set it clear above or below.
    const covers = lx < px! + 12 && lx + rw > px! - 12;
    const ly0 = covers ? (up ? py! - 14 - rh : py! + 14) : ey - rh / 2;
    const ly = Math.min(Math.max(ly0, 4), p.height - rh - 4);
    read.style.transform = `translate(${lx}px, ${ly}px)`;
  }

  let announceTimer = 0;
  function announceSoon() {
    clearTimeout(announceTimer);
    announceTimer = window.setTimeout(() => active && ctx.announce(readout().spoken), 450);
  }

  function setSurvey(x: number, y: number) {
    const s = study();
    sx = Math.min(Math.max(x, 0.5), s.cols - 0.5);
    sy = Math.min(Math.max(y, 0.5), s.rows - 0.5);
    showPoint = true;
    drawSurvey();
  }

  function drawScale() {
    const s = study();
    const r = stageRect();
    const pxPerM = r.width / cam.w / s.cell;
    const steps = [100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000];
    const len = steps.find((m) => m * pxPerM >= 56) ?? steps[steps.length - 1];
    scaleBar.style.width = `${len * pxPerM}px`;
    scaleText.textContent = len >= 1000 ? `${len / 1000} km` : `${len} m`;
  }

  // ── Pointer, wheel and keyboard ───────────────────────────────────────
  const pointers = new Map<number, { x: number; y: number }>();
  let drag: { x: number; y: number; cam: Camera; moved: boolean } | null = null;
  let pinch: { d: number; mx: number; my: number; cam: Camera } | null = null;

  const midDist = () => {
    const [a, b] = [...pointers.values()];
    return { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
  };

  art.addEventListener("pointerdown", (e) => {
    if (!active || mode !== "contour") return;
    art.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (e.pointerType === "touch") {
      if (pointers.size === 1) setSurvey(...clientToGrid(e.clientX, e.clientY));
      if (pointers.size === 2) pinch = { ...midDist(), cam: { ...cam } };
    } else if (e.button === 0) {
      drag = { x: e.clientX, y: e.clientY, cam: { ...cam }, moved: false };
    }
  });

  art.addEventListener("pointermove", (e) => {
    if (!active || mode !== "contour") return;
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (e.pointerType === "touch") {
      if (pinch && pointers.size >= 2 && canMove) {
        const m = midDist();
        const s = study();
        const r = stageRect();
        const z0 = s.view.w / pinch.cam.w;
        const z1 = Math.min(MAX_ZOOM, Math.max(minZoom(s), (z0 * m.d) / Math.max(pinch.d, 1)));
        const fx = (pinch.mx - r.left) / r.width;
        const fy = (pinch.my - r.top) / r.height;
        const u = pinch.cam.x + fx * pinch.cam.w;
        const v = pinch.cam.y + fy * pinch.cam.h;
        const w = s.view.w / z1;
        const hh = s.view.h / z1;
        const gx = (m.mx - r.left) / r.width;
        const gy = (m.my - r.top) / r.height;
        cam = { x: u - gx * w, y: v - gy * hh, w, h: hh };
        applyCam();
      } else if (pointers.size === 1) {
        setSurvey(...clientToGrid(e.clientX, e.clientY));
      }
      return;
    }
    if (drag && e.buttons & 1) {
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      if (!canMove) return;
      drag.moved = true;
      art.classList.add("is-panning");
      const r = stageRect();
      cam = {
        ...drag.cam,
        x: drag.cam.x - (dx / r.width) * drag.cam.w,
        y: drag.cam.y - (dy / r.height) * drag.cam.h,
      };
      applyCam();
    } else {
      setSurvey(...clientToGrid(e.clientX, e.clientY));
    }
  });

  const release = (e: PointerEvent) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (drag && !drag.moved && e.type === "pointerup") setSurvey(...clientToGrid(e.clientX, e.clientY));
    if (e.pointerType !== "touch") drag = null;
    art.classList.remove("is-panning");
    if (active && mode === "contour") announceSoon();
  };
  art.addEventListener("pointerup", release);
  art.addEventListener("pointercancel", release);

  art.addEventListener(
    "wheel",
    (e) => {
      if (!active || mode !== "contour" || !canMove) return;
      e.preventDefault();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(Math.exp(-dy * 0.0018), e.clientX, e.clientY);
    },
    { passive: false },
  );

  art.addEventListener("keydown", (e) => {
    if (!active) return;
    if (mode === "relief") {
      if (relief?.key(e)) e.preventDefault();
      return;
    }
    const s = study();
    const vis = visibleView();
    const step = vis.w * (e.shiftKey ? 0.08 : 0.02);
    let du = 0;
    let dv = 0;
    switch (e.key) {
      case "ArrowLeft":
        du = -step;
        break;
      case "ArrowRight":
        du = step;
        break;
      case "ArrowUp":
        dv = -step;
        break;
      case "ArrowDown":
        dv = step;
        break;
      case "+":
      case "=":
        e.preventDefault();
        zoomStep(1.5);
        return;
      case "-":
      case "_":
        e.preventDefault();
        zoomStep(1 / 1.5);
        return;
      default:
        return;
    }
    e.preventDefault();
    let [u, v] = gridToView(s, sx, sy);
    // If the point is off screen (after panning), bring it back to the middle first.
    if (u < vis.x || u > vis.x + vis.w || v < vis.y || v > vis.y + vis.h) {
      u = vis.x + vis.w / 2;
      v = vis.y + vis.h / 2;
    }
    u += du;
    v += dv;
    // Keep the point on screen: pan with it once it nears an edge.
    const m = Math.min(vis.w, vis.h) * 0.08;
    if (canMove) {
      if (u < vis.x + m) cam.x -= vis.x + m - u;
      if (u > vis.x + vis.w - m) cam.x += u - (vis.x + vis.w - m);
      if (v < vis.y + m) cam.y -= vis.y + m - v;
      if (v > vis.y + vis.h - m) cam.y += v - (vis.y + vis.h - m);
      cam = clampCamera(s, cam);
      setCamera(layer, cam);
      drawScale();
    }
    const nv = visibleView();
    u = Math.min(Math.max(u, nv.x), nv.x + nv.w);
    v = Math.min(Math.max(v, nv.y), nv.y + nv.h);
    setSurvey(...viewToGrid(s, u, v));
    announceSoon();
  });

  fig.addEventListener("keydown", (e) => {
    if (active && e.key === "Escape") {
      e.preventDefault();
      exit();
    }
  });

  zoomIn.addEventListener("click", () => zoomStep(1.5));
  zoomOut.addEventListener("click", () => zoomStep(1 / 1.5));
  contourBtn.addEventListener("click", () => setMode("contour"));
  reliefBtn.addEventListener("click", () => setMode("relief"));

  new ResizeObserver(() => {
    if (!active) return;
    drawScale();
    drawSurvey();
  }).observe(plate);

  // ── Relief ────────────────────────────────────────────────────────────
  function buildVE() {
    const s = study();
    const steps = VE_STEPS.filter((v) => v <= s.maxVE);
    if (!steps.includes(ve)) ve = Math.min(2, s.maxVE);
    veBar.replaceChildren(h("span", "tx-label", { "aria-hidden": "true" }, "Vertical exaggeration"));
    for (const v of steps) {
      // The accessible name is the visible "2×" (WCAG 2.5.3); the group supplies the context.
      const b = h("button", "tx-btn", { type: "button", "aria-pressed": String(v === ve) }, `${v}×`);
      b.addEventListener("click", () => {
        ve = v;
        veBar.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
        relief?.setVE(v);
        ctx.announce(`Vertical exaggeration ${v} times`);
      });
      veBar.append(b);
    }
  }

  /** The application's label describes the keys of the current mode. */
  function setArtLabel() {
    const s = study();
    art.setAttribute(
      "aria-label",
      mode === "relief"
        ? `Relief model of ${s.caption}. Arrow keys turn the model, Escape closes.`
        : `Survey of ${s.caption}. Arrow keys move the survey point, plus and minus zoom, Escape closes.`,
    );
  }

  async function setMode(m: "contour" | "relief") {
    if (m === mode && (m === "contour" || relief)) return;
    mode = m;
    contourBtn.setAttribute("aria-pressed", String(m === "contour"));
    reliefBtn.setAttribute("aria-pressed", String(m === "relief"));
    fig.classList.toggle("terrain--relief", m === "relief");
    veBar.hidden = m !== "relief";
    zoomBar.hidden = m === "relief";
    scale.hidden = m === "relief";
    if (m === "contour") contourHint();
    else if (coarse) setHint("Drag to turn the model");
    else setHint("Drag to turn", " · or use arrow keys");
    setArtLabel();
    drawSurvey();
    if (m === "contour") {
      relief?.destroy();
      relief = null;
      ctx.announce("Contour view");
      return;
    }
    buildVE();
    await openRelief();
  }

  async function openRelief() {
    const l = layer;
    const s = l.study;
    plate.classList.add("is-loading");
    try {
      const [mod, e] = await Promise.all([import("./relief"), loadElevation(s)]);
      if (mode !== "relief" || layer !== l || !active) return;
      relief?.destroy();
      const vis = visibleView();
      const [gx0, gy0] = viewToGrid(s, vis.x, vis.y);
      relief = await mod.createRelief({
        host: plate,
        before: ui,
        study: s,
        elevation: e,
        region: { x: gx0, y: gy0, w: vis.w, h: vis.h },
        ve,
        animate: !reduce.matches,
      });
      ctx.announce(
        `Relief view of ${s.title}, vertical exaggeration ${ve} times. ${relief.kind === "webgl" ? "" : "Simplified drawing. "}Arrow keys turn the model.`,
      );
    } catch {
      ctx.announce("Relief view is unavailable here.");
      setHint("Relief view unavailable");
      mode = "relief";
      setMode("contour");
    } finally {
      plate.classList.remove("is-loading");
    }
  }

  // ── Enter, exit, switch ───────────────────────────────────────────────
  async function bind(l: Layer, keepOffset: boolean) {
    layer = l;
    const s = l.study;
    elev = null;
    elevFailed = false;
    sx = s.marker[0];
    sy = s.marker[1];
    showPoint = true;
    canMove = await ctx.ensureLive(l);
    if (layer !== l || !active) return;
    // Terraced plates are oblique at rest; Explore shows their plan view (drawn on first use).
    void ensurePlan(l);
    const [ox, oy] = keepOffset ? currentOffset(l) : [0, 0];
    ctx.stopAmbient(l);
    cam = { x: s.view.x + ox, y: s.view.y + oy, w: s.view.w, h: s.view.h };
    applyCam();
    setArtLabel();
    loadElevation(s)
      .then((e) => {
        if (layer !== l) return;
        elev = e;
        drawSurvey();
      })
      .catch(() => {
        elevFailed = true;
        drawSurvey();
      });
    if (mode === "relief") {
      buildVE();
      openRelief();
    }
  }

  async function enter() {
    if (active) return;
    active = true;
    cancelAnimationFrame(camAnim);
    exploreBtn.setAttribute("aria-pressed", "true");
    exploreLabel.textContent = "Close the survey";
    fig.classList.add("terrain--exploring");
    ui.hidden = false;
    art.setAttribute("role", "application");
    art.setAttribute("aria-roledescription", "terrain survey");
    art.tabIndex = 0;
    await bind(ctx.getLayer(), true);
    if (!active) return;
    art.focus({ preventScroll: true });
    // Give the elevation grid a moment so the first announcement carries a height.
    await Promise.race([loadElevation(study()).catch(() => null), new Promise((r) => setTimeout(r, 1500))]);
    if (!active) return;
    ctx.announce(
      `Exploring ${study().caption}. ${readout().spoken} Arrow keys move the survey point; plus and minus zoom; Escape closes.`,
    );
  }

  function exit() {
    if (!active) return;
    active = false;
    clearTimeout(announceTimer);
    relief?.destroy();
    relief = null;
    if (mode === "relief") {
      mode = "contour";
      contourBtn.setAttribute("aria-pressed", "true");
      reliefBtn.setAttribute("aria-pressed", "false");
      veBar.hidden = true;
      zoomBar.hidden = false;
      scale.hidden = false;
    }
    const focusInside = fig.contains(document.activeElement) && document.activeElement !== exploreBtn;
    fig.classList.remove("terrain--exploring", "terrain--relief");
    ui.hidden = true;
    drawSurvey();
    art.setAttribute("role", "img");
    art.removeAttribute("aria-roledescription");
    art.removeAttribute("tabindex");
    ctx.restoreLabel();
    exploreBtn.setAttribute("aria-pressed", "false");
    exploreLabel.textContent = restLabel;
    if (focusInside) exploreBtn.focus();
    const l = layer;
    animateCam({ ...l.study.view }, reduce.matches ? 0 : 700, () => {
      if (!active && l === ctx.getLayer()) ctx.resumeAmbient();
    });
  }

  return {
    get active() {
      return active;
    },
    enter,
    exit,
    setLayer(l: Layer) {
      relief?.destroy();
      relief = null;
      bind(l, false);
    },
  };
}
