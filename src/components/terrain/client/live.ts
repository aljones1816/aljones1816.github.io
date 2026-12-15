/**
 * Live contour rendering (lazy chunk). Draws the study from contours.json with the very same
 * renderer and treatment that wrote the build-time static.svg (../render/), then swaps it in
 * underneath the marker. It covers the whole processing grid, not just the frame, so the
 * composition can drift through real terrain and Explore can pan and zoom out across it. The
 * survey grid is drawn too, hidden until Explore.
 */
import type { Layer } from "./layer";
import type { StudyData } from "./types";
import { gridToView, type Camera } from "./geom";
import { renderSvg, type ContoursV2 } from "../render/svg";
import { treatmentFor } from "../render/treatments";

export type Contours = ContoursV2;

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

export async function attachLive(layer: Layer): Promise<void> {
  if (layer.live) return;
  const s = layer.study;
  const c = await loadContours(s);
  const markup = renderSvg(c, s, treatmentFor(s.id), { grid: true });
  const tpl = document.createElement("template");
  tpl.innerHTML = markup;
  const svg = tpl.content.firstElementChild as SVGSVGElement;
  svg.setAttribute("class", "terrain__live");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");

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
