import type { StudyData } from "./types";
import type { Sky } from "../render/sun";

/** One study's artwork inside the plate. Switching studies crossfades between two layers. */
export interface Layer {
  el: HTMLElement;
  stage: HTMLElement;
  marker: HTMLElement;
  study: StudyData;
  /** First-paint artwork (the render layer's time-neutral static.svg), removed once the lit
   * live SVG has faded in over it. */
  img: HTMLImageElement | null;
  /** Live SVG built from contours.json, or null until (and unless) it loads. */
  live: SVGSVGElement | null;
  livePromise?: Promise<boolean>;
  /** Ambient drift (Web Animations API, compositor-driven). */
  anim: Animation | null;
  /** The sky the live plate is lit for, and the stop for its two-minute light clock. */
  sky?: Sky;
  stopClock?: () => void;
  /** Run the light clock now (set while it runs): the sun slider calls it when it lets go. */
  tick?: () => void;
}
