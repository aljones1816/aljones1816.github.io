import type { StudyData } from "./types";

/** One study's artwork inside the plate. Switching studies crossfades between two layers. */
export interface Layer {
  el: HTMLElement;
  stage: HTMLElement;
  marker: HTMLElement;
  study: StudyData;
  /** First-paint artwork (the pipeline's static.svg), removed once the live SVG is up. */
  img: HTMLImageElement | null;
  /** Live SVG built from contours.json, or null until (and unless) it loads. */
  live: SVGSVGElement | null;
  livePromise?: Promise<boolean>;
  /** Ambient drift (Web Animations API, compositor-driven). */
  anim: Animation | null;
}
