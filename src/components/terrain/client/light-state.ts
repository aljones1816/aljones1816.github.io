/**
 * The light the plate is currently drawn with, shared by the lazy chunks: the live plate
 * (./live.ts) sets it; the relief model (./relief-gl.ts) lights itself the same way.
 */
import type { Sky } from "../render/sun";
import { DEFAULT_PRESET, isPreset, type PresetName } from "../render/treatments";

function fromQuery(): { preset: PresetName; fixed: Date | null } {
  let preset: PresetName = DEFAULT_PRESET;
  let fixed: Date | null = null;
  try {
    const q = new URLSearchParams(location.search);
    const p = q.get("preset");
    if (isPreset(p)) preset = p;
    // Deterministic test hook: ?sun=2026-06-21T18:00:00Z fixes the instant (sun and moon).
    const t = q.get("sun");
    if (t && !Number.isNaN(Date.parse(t))) fixed = new Date(t);
  } catch {
    /* no query: defaults */
  }
  return { preset, fixed };
}

const q = fromQuery();

export const lightState: {
  preset: PresetName;
  fixed: Date | null;
  sky: Sky | null;
  /** True while the sun slider (./slider.ts) is in use: the light clock and the sky caption
   * leave the plate and the caption line to it. */
  scrub: boolean;
} = {
  preset: q.preset,
  fixed: q.fixed,
  sky: null,
  scrub: false,
};

export const now = () => lightState.fixed ?? new Date();
