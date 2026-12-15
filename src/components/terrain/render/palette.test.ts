import test from "node:test";
import assert from "node:assert/strict";
import { DAYLIGHT, DUSK, GOLDEN_0, GOLDEN_6, MOONLIGHT, rampColor, rampLut, STYLES, toneField, weights, rgb, sampleRamp, type Ramp } from "./palette.ts";
import { normals, surface } from "./shade.ts";
import type { Sky } from "./sun.ts";

const sky = (sunAlt: number, moonAlt = -30, fraction = 0, az = 200): Sky => ({
  at: new Date(0),
  sun: { azimuth: az, altitude: sunAlt },
  moon: { azimuth: 150, altitude: moonAlt, fraction },
  night: 0,
} as unknown as Sky);

test("ramp blend weights are continuous in solar altitude", () => {
  let prev = weights(sky(40));
  for (let e = 40; e >= -20; e -= 0.05) {
    const w = weights(sky(e));
    for (const k of ["golden", "horizon", "dusk", "night", "sun", "glow"] as const) {
      assert.ok(Math.abs(w[k] - prev[k]) < 0.03, `${k} jumps at ${e.toFixed(2)}°`);
    }
    prev = w;
  }
});

test("each regime's ramp is its tokens (within OKLab round-trip rounding)", () => {
  const B = STYLES.sage;
  const at = (k: number, lit: number, r: Ramp) => {
    r.forEach((hex, i) => {
      const got = rampColor(B, weights(k as unknown as Sky), lit, i / (r.length - 1));
      rgb(hex).forEach((v, ch) => assert.ok(Math.abs(got[ch] - v) <= 1.01, `${hex} vs ${got}`));
    });
  };
  const S = (e: number, m = -30, f = 0) => sky(e, m, f) as unknown as number;
  at(S(40), 1, DAYLIGHT); // daylight kept exactly above 20°
  at(S(20), 1, DAYLIGHT);
  at(S(6), 1, GOLDEN_6); // sunlit surfaces at 6°…
  at(S(0.0001), 1, GOLDEN_0); // …and on the horizon
  at(S(6), 0, DAYLIGHT); // shade stays the cool daylight ramp
  at(S(-4), 0, DUSK);
  at(S(-20, 40, 1), 0, MOONLIGHT);
});

test("5-stop ramps are sampled by tone position", () => {
  assert.deepEqual(sampleRamp(GOLDEN_6, 0.5), rgb(GOLDEN_6[2]));
  assert.deepEqual(sampleRamp(DAYLIGHT, 0.4), rgb(DAYLIGHT[2]));
});

test("ramp lookup hits the stops and stays between neighbours", () => {
  const lut = rampLut(DAYLIGHT);
  assert.deepEqual([lut[0], lut[1], lut[2]], rgb(DAYLIGHT[0]));
  assert.deepEqual([lut[765], lut[766], lut[767]], rgb(DAYLIGHT[5]));
  for (let i = 0; i < 255; i++) assert.ok(lut[(i + 1) * 3] >= lut[i * 3] - 1, "monotone red channel");
});

test("night exposure follows the moon: none < crescent < full", () => {
  // a 40 x 40 cone
  const cols = 40;
  const rows = 40;
  const data = new Int16Array(cols * rows);
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) data[y * cols + x] = Math.max(0, 4000 - 200 * Math.hypot(x - 20, y - 20));
  const s = surface({ cols, rows, data }, 0.6);
  const N = normals(s, 30, 1);
  const mean = (k: Sky) => {
    const f = toneField(s, N, 30, k, STYLES.sage, 1).t;
    return f.reduce((a, b) => a + b, 0) / f.length;
  };
  const none = mean(sky(-40, -20, 0.3));
  const crescent = mean(sky(-40, 15, 0.15));
  const full = mean(sky(-40, 60, 1));
  const noon = mean(sky(60));
  assert.ok(none < 0.1, `moonless stays at the bottom of the ramp (${none})`);
  assert.ok(none < crescent && crescent < full && full < noon, `${none} ${crescent} ${full} ${noon}`);
});
