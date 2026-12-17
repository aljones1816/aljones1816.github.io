/**
 * The light the plate is currently drawn with, shared by the lazy chunks: the live plate
 * (./live.ts) sets it; the relief model (./relief-gl.ts) lights itself the same way.
 */
import type { Sky } from "../render/sun";
import { isDaylight, type DaylightName } from "../render/ramp";
import { DEFAULT_PRESET, isPreset, type PresetName } from "../render/treatments";

function fromQuery(): { preset: PresetName; fixed: Date | null; daylight: DaylightName | null } {
  let preset: PresetName = DEFAULT_PRESET;
  let fixed: Date | null = null;
  let daylight: DaylightName | null = null;
  try {
    const q = new URLSearchParams(location.search);
    const p = q.get("preset");
    if (isPreset(p)) preset = p;
    // Deterministic test hook: ?sun=2026-06-21T18:00:00Z fixes the instant (sun and moon).
    const t = q.get("sun");
    if (t && !Number.isNaN(Date.parse(t))) fixed = new Date(t);
    // Midday colour study: ?daylight=sage|limestone|forest|deepforest|granite|hay swaps the high-sun ramp
    // (render/ramp.ts DAYLIGHT_VARIANTS). Dev, review and mockup builds only.
    const d = q.get("daylight");
    if (__TERRAIN_REVIEW__ && isDaylight(d)) daylight = d;
  } catch {
    /* no query: defaults */
  }
  return { preset, fixed, daylight };
}

const q = fromQuery();

export const lightState: {
  preset: PresetName;
  fixed: Date | null;
  /** Midday colour study variant, or null for the shipping ramp (always null in production). */
  daylight: DaylightName | null;
  sky: Sky | null;
  /** True while the sun slider (./slider.ts) is in use: the light clock and the sky caption
   * leave the plate and the caption line to it. */
  scrub: boolean;
} = {
  preset: q.preset,
  fixed: q.fixed,
  daylight: q.daylight,
  sky: null,
  scrub: false,
};

export const now = () => lightState.fixed ?? new Date();
