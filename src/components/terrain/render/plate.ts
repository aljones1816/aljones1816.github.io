/**
 * What light falls on a plate: from the sky over the place (render/sun.ts) and the treatment,
 * the tone plates to trace (render/shade.ts) and how to print them. Pure, shared by the build
 * (the neutral first paint), the sheets and the browser.
 */
import type { Light, ToneStep } from "./shade.ts";
import type { Sky } from "./sun.ts";
import { NIGHT, PRESET, type Treatment } from "./treatments.ts";

export interface ToneJob {
  kind: "neutral" | "sun" | "moon";
  light: Light;
  /** Smoothing (cells) of the lit surface. */
  sigma: number;
  steps: ToneStep[];
  paint: { fill: string; opacity: number }[];
}

export interface PlatePlan {
  /** 0 = day plate … 1 = night plate (civil-twilight crossfade). */
  night: number;
  jobs: ToneJob[];
}

const smooth = (x: number) => {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
};

/** Direct sunlight fades out over the last few degrees before the sun sets (and in after it
 * rises): long shadows at 3°, none once the sun's centre is on the horizon. */
export const sunStrength = (altitude: number) => smooth(altitude / 3);

/** Moonlight: by phase, and fading in over the first 8° above the horizon. */
export const moonStrength = (altitude: number, fraction: number) => fraction * smooth(altitude / 8);

/** Printing contrast for a high sun. Tone steps are fractions of the light flat ground gets,
 * so under a near-overhead sun nearly every slope clears them and the plate would print blank.
 * Like choosing a harder paper grade, the lighter steps (k > 0) tighten as the sun climbs: the
 * gain is what makes a 25°-steep slope facing away from the sun reach the middle of the range.
 * Monotonic in the real illumination, never above 1 for a low sun, and it never touches the
 * k = 0 step, which is always true shadow only. */
export function contrastGain(altitude: number): number {
  const e = (Math.min(89, Math.max(1, altitude)) * Math.PI) / 180;
  const ref = 1 - Math.sin(e - (25 * Math.PI) / 180) / Math.sin(e); // darkening of that slope
  return Math.max(1, 0.6 / Math.max(ref, 1e-3));
}

const graded = (k: number, gain: number) => (k > 0 ? 1 - (1 - k) / gain : k);

export function planPlate(t: Treatment, sky: Sky | null): PlatePlan {
  const preset = PRESET[t.preset];
  const paint = (steps: { fill: string; opacity?: number }[], k: number) =>
    steps.map((s) => ({ fill: s.fill, opacity: (s.opacity ?? 1) * k }));
  if (!sky) {
    return {
      night: 0,
      jobs: [
        {
          kind: "neutral",
          light: { azimuth: 0, altitude: 90, ve: t.light.ve, cast: false },
          sigma: t.light.sigma,
          steps: preset.neutral.map(({ k }) => ({ k })),
          paint: paint(preset.neutral, 1),
        },
      ],
    };
  }
  const jobs: ToneJob[] = [];
  const sun = sunStrength(sky.sun.altitude);
  if (sun > 0.01 && sky.sun.altitude > 0) {
    jobs.push({
      kind: "sun",
      light: { azimuth: sky.sun.azimuth, altitude: sky.sun.altitude, ve: t.light.ve, cast: true },
      sigma: t.light.sigma,
      steps: preset.sun.map(({ k }) => ({ k: graded(k, contrastGain(sky.sun.altitude)) })),
      paint: paint(preset.sun, sun),
    });
  }
  const moon = moonStrength(sky.moon.altitude, sky.moon.fraction) * sky.night;
  if (moon > 0.02 && sky.moon.altitude > 0) {
    jobs.push({
      kind: "moon",
      light: { azimuth: sky.moon.azimuth, altitude: sky.moon.altitude, ve: t.light.ve, cast: true },
      sigma: t.light.sigma + NIGHT.moonSigma,
      steps: NIGHT.moon.map(({ k, above }) => ({ k, above })),
      paint: paint(NIGHT.moon, moon),
    });
  }
  return { night: sky.night, jobs };
}
