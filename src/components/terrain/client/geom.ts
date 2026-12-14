/** Pure geometry shared by the build step and the client. Grid units throughout. */
import type { Rect, StudyData } from "./types";

/** Centre of the default viewport: the fixed pivot of the study's rotation. */
export function pivot(s: Pick<StudyData, "view">): [number, number] {
  return [s.view.x + s.view.w / 2, s.view.y + s.view.h / 2];
}

/** Grid point → view space (the artwork's SVG user space, rotation applied clockwise). */
export function gridToView(s: Pick<StudyData, "view" | "rot">, x: number, y: number): [number, number] {
  if (!s.rot) return [x, y];
  const [cx, cy] = pivot(s);
  const t = (s.rot * Math.PI) / 180;
  const dx = x - cx;
  const dy = y - cy;
  return [cx + dx * Math.cos(t) - dy * Math.sin(t), cy + dx * Math.sin(t) + dy * Math.cos(t)];
}

/** View space → grid point (inverse of gridToView). */
export function viewToGrid(s: Pick<StudyData, "view" | "rot">, u: number, v: number): [number, number] {
  if (!s.rot) return [u, v];
  const [cx, cy] = pivot(s);
  const t = (-s.rot * Math.PI) / 180;
  const du = u - cx;
  const dv = v - cy;
  return [cx + du * Math.cos(t) - dv * Math.sin(t), cy + du * Math.sin(t) + dv * Math.cos(t)];
}

/** Resting marker position as [left%, top%] of the default viewport. */
export function markerPercent(s: Pick<StudyData, "view" | "rot" | "marker">): [number, number] {
  const [u, v] = gridToView(s, s.marker[0], s.marker[1]);
  return [((u - s.view.x) / s.view.w) * 100, ((v - s.view.y) / s.view.h) * 100];
}

/** Grid point → NAD83 [lon, lat] by the manifest's linear fit. */
export function gridToLonLat(s: Pick<StudyData, "geo">, x: number, y: number): [number, number] {
  const [a, b, c, d, e, f] = s.geo;
  return [a + b * x + c * y, d + e * x + f * y];
}

export function formatLonLat(lon: number, lat: number, digits = 3): string {
  const ns = lat >= 0 ? "N" : "S";
  const ew = lon >= 0 ? "E" : "W";
  return `${Math.abs(lat).toFixed(digits)}° ${ns}  ${Math.abs(lon).toFixed(digits)}° ${ew}`;
}

export type Camera = Rect;

/** Keep a camera rectangle inside the grid (exact for unrotated studies). */
export function clampCamera(s: StudyData, cam: Camera): Camera {
  const w = Math.min(cam.w, s.cols);
  const h = Math.min(cam.h, s.rows);
  return {
    x: Math.min(Math.max(cam.x, 0), s.cols - w),
    y: Math.min(Math.max(cam.y, 0), s.rows - h),
    w,
    h,
  };
}
