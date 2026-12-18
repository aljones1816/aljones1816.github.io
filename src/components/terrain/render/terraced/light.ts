/**
 * Terraced relief, stage 3: which light falls on the shelves, from the real sky (render/sun.ts).
 *
 * By day the sun, at full strength above 3° and fading smoothly to nothing at the horizon (so the
 * long dawn shadows arrive gradually rather than switching on). Only once the sun is below the
 * horizon, the moon if it is up: strength = illuminated fraction × smoothstep over its first 10°
 * of altitude. Neither up (or no sky): no light, and the plate keeps only its sculptural base
 * (permanent wall contrast, no cast shadow). Nothing is invented. `night` passes through
 * sky.night (civil-twilight crossfade) for the grade.
 */
import type { Sky } from "../sun.ts";
import type { Light } from "./types.ts";

const SUN_FULL = 3; // degrees: sun strength 1 above this
const MOON_FULL = 10; // degrees: moon strength reaches its phase fraction here

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export function skyLight(sky: Sky | null): { light: Light | null; night: number } {
  if (!sky) return { light: null, night: 0 };
  const night = sky.night;
  const { sun, moon } = sky;
  if (sun.altitude > 0) {
    const strength = smooth(0, SUN_FULL, sun.altitude);
    return { light: strength > 0 ? { azimuth: sun.azimuth, altitude: sun.altitude, strength } : null, night };
  }
  if (moon.altitude > 0) {
    const strength = moon.fraction * smooth(0, MOON_FULL, moon.altitude);
    if (strength > 0) return { light: { azimuth: moon.azimuth, altitude: moon.altitude, strength }, night };
  }
  return { light: null, night };
}
