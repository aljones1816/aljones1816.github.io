/**
 * Live contour rendering (lazy chunk). Builds an SVG from contours.json that is drawn exactly
 * like the pipeline's static.svg (same paths, weights and tones, read from it at build time),
 * then swaps it in underneath the marker. Because it covers the whole processing grid, not
 * just the default viewport, the composition can drift through real terrain.
 */
import type { Layer } from "./layer";
import type { StudyData } from "./types";
import { gridToView, pivot, type Camera } from "./geom";

export interface Contours {
  cols: number;
  rows: number;
  levels: { elev: number; index: boolean; d: string }[];
  bands?: { from: number; to: number | null; d: string }[];
  water?: { d: string };
  shoreline?: { d: string };
}

const NS = "http://www.w3.org/2000/svg";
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

/** Projected-grid (UTM) lines across the whole grid, at the static artwork's spacing. */
function gridPath(s: StudyData): string {
  const sp = s.gridSpacing;
  const out: string[] = [];
  for (let E = Math.ceil(s.originX / sp) * sp; E < s.originX + s.cols * s.cell; E += sp) {
    out.push(`M${((E - s.originX) / s.cell).toFixed(1)} 0V${s.rows}`);
  }
  for (let N = Math.ceil((s.originY - s.rows * s.cell) / sp) * sp; N < s.originY; N += sp) {
    out.push(`M0 ${((s.originY - N) / s.cell).toFixed(1)}H${s.cols}`);
  }
  return out.join("");
}

export async function attachLive(layer: Layer): Promise<void> {
  if (layer.live) return;
  const s = layer.study;
  const c = await loadContours(s);
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", "terrain__live");
  svg.setAttribute("viewBox", `${s.view.x} ${s.view.y} ${s.view.w} ${s.view.h}`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const g = document.createElementNS(NS, "g");
  if (s.rot) {
    const [cx, cy] = pivot(s);
    g.setAttribute("transform", `rotate(${s.rot} ${cx} ${cy})`);
  }
  svg.append(g);

  const add = (d: string | undefined, style: string) => {
    if (!d) return;
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", d);
    p.setAttribute("style", style);
    g.append(p);
  };
  const line = "fill:none;vector-effect:non-scaling-stroke;stroke-linejoin:round;stroke-linecap:round;";
  const fill = (f: string, o: number) => `fill:${f};fill-opacity:${o};fill-rule:evenodd;stroke:none`;

  add(c.water?.d, fill(s.style.water, 1));
  (c.bands ?? []).forEach((b, k) => {
    const [f, o] = s.style.bands[Math.min(k, s.style.bands.length - 1)] ?? ["#D2D9CB", 0.55];
    add(b.d, fill(f, o));
  });
  add(gridPath(s), line + s.style.g);
  add(c.levels.filter((l) => !l.index).map((l) => l.d).join(""), line + s.style.c);
  add(c.levels.filter((l) => l.index).map((l) => l.d).join(""), line + s.style.i);
  add(c.shoreline?.d, line + s.style.s);

  layer.stage.insertBefore(svg, layer.marker);
  layer.live = svg;
  // Let the live drawing paint before the identical static image underneath goes.
  const img = layer.img;
  layer.img = null;
  if (img) requestAnimationFrame(() => requestAnimationFrame(() => img.remove()));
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
