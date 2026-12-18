/**
 * Terraced relief, stage 2: cast shadows of the displayed shelves.
 *
 * The geometry is the TierGrid's stepped solid: every sample is a flat shelf at tier × step
 * (grid units, the same units as x and y, so the real sun angle acts on the exaggerated relief
 * actually drawn — a stylised relief, not a to-scale shadow map). Water is at height 0 and casts
 * nothing.
 *
 * Method: exact rays, all at once. Samples are walked along parallel lines running away from the
 * light (a Bresenham family: every sample lies on exactly one line), remembering on each line
 * where shelves of each height 1…5 were last seen upwind. A sample of tier t is shaded by the
 * nearest upwind sample of every higher level L at distance d when its clearance
 * delta = (L − t)·step − d·tan(altitude) is positive. A shelf never shades itself (only higher
 * levels count). O(samples × tiers), independent of sun altitude. Where a line steps diagonally
 * the corner sample it passes is counted as a caster too (a supercover), so no line slips
 * through a thin shelf and leaves a lit streak inside a shadow.
 *
 * Edges: the penumbra is a fixed horizontal width on the ground, the same at every altitude and
 * on every side. At the shadow's end the shade eases in over PENUMBRA grid units of ground
 * (delta / tan(altitude) is how far inside the shadow a sample lies, so a clearance-based
 * ramp would smear over ¼ step / tan(alt): 10 units at noon, 30+ on a winter morning); the
 * reach cap ends the same way. The sides are where neighbouring lines part; a small tent blur
 * of the result (radius SIDE_BLUR samples, only among samples of the same shelf, so nothing
 * bleeds onto the shelf casting it or across a cut) antialiases their sample steps. Both are
 * anchored to grid samples: deterministic, and fixed to the plate as it drifts.
 *
 * Limits (documented, stylistic):
 *  - altitude is clamped to [MIN_ALT, 89.9]°: below 2° the rays would cross the whole plate;
 *  - the reach is capped at MAX_REACH_STEPS × step horizontally: the approved reference's own
 *    reach (its march stopped at ≈ 0.338 domain units, ≈ 4.5 of its 0.0747 shelf heights). The
 *    relief is exaggerated (a shelf is ≈ 24 grid units tall), so uncapped real low-sun shadows
 *    would turn every winter morning into a shadow map; the sun's direction and altitude stay
 *    real, and the shadows still lengthen as it sinks, up to this reach.
 */
import { TIERS, WATER, type Light, type TierGrid } from "./types.ts";

export const MIN_ALT = 2;
export const MAX_REACH_STEPS = 4.5;
/** Width of the shadow's soft edge on the ground, grid units (all sides, any altitude). */
export const PENUMBRA = 0.75;
/** Tent blur radius (shadow samples) that antialiases the shadow's sides. */
export const SIDE_BLUR = 1;

export function castShadow(g: TierGrid, step: number, light: Light | null): Float32Array {
  const W = g.cols * g.sub;
  const H = g.rows * g.sub;
  const out = new Float32Array(W * H);
  if (!light || !(light.strength > 0) || !(step > 0)) return out;
  const strength = Math.min(1, light.strength);
  const alt = (Math.min(89.9, Math.max(MIN_ALT, light.altitude)) * Math.PI) / 180;
  const tan = Math.tan(alt);
  const az = (light.azimuth * Math.PI) / 180;
  // Toward the light in grid units (x east, y south); the walk goes the other way.
  const lx = Math.sin(az);
  const ly = -Math.cos(az);
  const xMain = Math.abs(lx) >= Math.abs(ly);
  const nMain = xMain ? W : H;
  const nCross = xMain ? H : W;
  const dMain = xMain ? -lx : -ly; // walk direction along main
  const dCross = xMain ? -ly : -lx;
  const stepMain = dMain >= 0 ? 1 : -1;
  const slope = dCross / Math.abs(dMain || 1e-12); // cross change per main step
  const start = stepMain > 0 ? 0 : nMain - 1;
  const stepDist = Math.sqrt(1 + slope * slope) / g.sub; // grid units per main step
  const maxD = MAX_REACH_STEPS * step;
  const pen = PENUMBRA;
  const tiers = g.tiers;
  const last = new Float64Array(TIERS); // main index where level L was last seen; -Inf = never
  const span = Math.ceil(Math.abs(slope) * (nMain - 1)) + 1;
  const cLo = slope >= 0 ? -span : -1;
  const cHi = slope >= 0 ? nCross : nCross + span;
  const off = new Int32Array(nMain); // integer cross offset per main step, shared by every line
  for (let k = 0; k < nMain; k++) off[k] = Math.round(slope * k);
  let corner = -1, cornerK = 0;
  const markCorner = () => {
    if (corner < 0 || corner >= nCross) return;
    const m = start + stepMain * cornerK;
    const tc = tiers[xMain ? corner * W + m : m * W + corner];
    if (tc === WATER) return;
    for (let L = 1; L <= tc; L++) if (last[L] < cornerK) last[L] = cornerK;
  };
  for (let c0 = cLo; c0 <= cHi; c0++) {
    last.fill(-Infinity);
    let seen = false;
    for (let k = 0; k < nMain; k++) {
      const c = c0 + off[k];
      if (seen && k > 0 && off[k] !== off[k - 1]) {
        // Supercover: the corner this diagonal step cuts, at main k on the previous cross line,
        // counts as seen upwind (from the next sample on).
        corner = c0 + off[k - 1];
        cornerK = k;
      } else corner = -1;
      if (c < 0 || c >= nCross) {
        if (seen && (slope >= 0 ? c >= nCross : c < 0)) break; // left the grid for good
        continue;
      }
      seen = true;
      const m = start + stepMain * k;
      const i = xMain ? c * W + m : m * W + c;
      const t = tiers[i];
      if (t === WATER) {
        markCorner();
        continue; // height 0, never casts; receives nothing (drawn as paper)
      }
      let best = 0;
      for (let L = t + 1; L < TIERS; L++) {
        const lk = last[L];
        if (lk === -Infinity) continue;
        const d = (k - lk - 0.5) * stepDist;
        if (d > maxD) continue;
        const delta = (L - t) * step - d * tan;
        if (delta <= 0) continue;
        // Ground inside the shadow's end (delta / tan) and inside the reach, both over `pen`.
        let s = Math.min(delta / tan, maxD - d) / pen;
        s = s >= 1 ? 1 : s * s * (3 - 2 * s);
        if (s > best) {
          best = s;
          if (best >= 1) break;
        }
      }
      out[i] = best * strength;
      for (let L = 1; L <= t; L++) last[L] = k;
      markCorner();
    }
  }
  return SIDE_BLUR > 0 ? blurWithin(out, tiers, W, H, SIDE_BLUR) : out;
}

/** Separable tent blur of `v`, each sample averaged only with samples of its own tier. */
export function blurWithin(v: Float32Array, tiers: Uint8Array, W: number, H: number, R: number): Float32Array {
  const tmp = new Float32Array(v.length);
  const out = new Float32Array(v.length);
  const pass = (src: Float32Array, dst: Float32Array, horizontal: boolean) => {
    const n = horizontal ? W : H;
    const m = horizontal ? H : W;
    for (let a = 0; a < m; a++) {
      for (let b = 0; b < n; b++) {
        const i = horizontal ? a * W + b : b * W + a;
        const t = tiers[i];
        if (t === WATER) continue;
        let acc = src[i] * (R + 1), ws = R + 1;
        for (let o = 1; o <= R; o++) {
          const w = R + 1 - o;
          if (b - o >= 0) {
            const j = horizontal ? i - o : i - o * W;
            if (tiers[j] === t) ((acc += src[j] * w), (ws += w));
          }
          if (b + o < n) {
            const j = horizontal ? i + o : i + o * W;
            if (tiers[j] === t) ((acc += src[j] * w), (ws += w));
          }
        }
        dst[i] = acc / ws;
      }
    }
  };
  pass(v, tmp, true);
  pass(tmp, out, false);
  return out;
}
