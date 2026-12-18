import test from "node:test";
import assert from "node:assert/strict";
import { defaultSpec, field, normalize, tierGrid, tierOf } from "./quantize.ts";
import { castShadow } from "./shadow.ts";
import { renderTerraces } from "./raster.ts";
import { skyLight } from "./light.ts";
import { STEP_OF_FRAME, TILT_DEG, WATER, type Field, type Grade, type Light, type RGB, type TerraceSpec, type TierGrid } from "./types.ts";
import type { Sky } from "../sun.ts";

const NODATA = -32768;
const spec = (o: Partial<TerraceSpec> = {}): TerraceSpec => ({ lo: 0, hi: 600, gamma: 1, thresholds: [1 / 6, 2 / 6, 3 / 6, 4 / 6, 5 / 6], sigma: 0, step: 4, ...o });
const PIG: RGB[] = [[229, 216, 181], [214, 178, 83], [198, 129, 57], [185, 77, 59], [77, 91, 117], [35, 55, 78]];
const GRADE: Grade = { pigments: PIG, ink: [24, 41, 62], paper: [241, 239, 230], night: 0 };
const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** n×n field, metres, from f(x, y) at cell centres. */
function fieldOf(n: number, f: (x: number, y: number) => number): Field {
  const h = new Float32Array(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) h[y * n + x] = f(x + 0.5, y + 0.5);
  return { cols: n, rows: n, h };
}
/** A tier-3 square plateau (x, y in [20, 40)) on tier-0 ground. */
const plateau = () => fieldOf(60, (x, y) => (x >= 20 && x < 40 && y >= 20 && y < 40 ? 350 : 50));
const sunAt = (azimuth: number, altitude: number): Light => ({ azimuth, altitude, strength: 1 });

test("quantisation boundaries: below / at / above every threshold", () => {
  const s = spec();
  for (let k = 1; k <= 5; k++) {
    const m = (k / 6) * 600;
    assert.equal(tierOf(m - 0.01, s), k - 1, `below ${m}`);
    assert.equal(tierOf(m, s), k, `at ${m}`);
    assert.equal(tierOf(m + 0.01, s), k, `above ${m}`);
  }
  assert.equal(tierOf(-5, s), 0);
  assert.equal(tierOf(600, s), 5);
  assert.equal(tierOf(1e5, s), 5);
  assert.equal(tierOf(NaN, s), WATER);
  assert.equal(normalize(300, s), 0.5);
  assert.ok(Number.isNaN(normalize(NaN, s)));
  // custom thresholds and gamma are honoured
  const c = spec({ thresholds: [0.05, 0.1, 0.2, 0.4, 0.7], gamma: 0.5 });
  assert.equal(tierOf(0.01 * 600, c), 2); // v = sqrt(0.01) = 0.1 → at the second threshold
});

test("field: decimetres → metres, NODATA → NaN, land-only smoothing never bleeds across the coast", () => {
  const cols = 20, rows = 10;
  const data = new Int16Array(cols * rows);
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) data[y * cols + x] = x < 10 ? NODATA : 2000;
  const raw = field(data, cols, rows, 0);
  assert.ok(Number.isNaN(raw.h[0]));
  assert.equal(raw.h[15], 200);
  const smooth = field(data, cols, rows, 2);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < 10; x++) assert.ok(Number.isNaN(smooth.h[y * cols + x]), "water stays water");
    for (let x = 10; x < cols; x++) assert.ok(Math.abs(smooth.h[y * cols + x] - 200) < 1e-3, "coast not dragged to sea level");
  }
});

test("flat terrain stays one shelf (no invented features); results are deterministic", () => {
  const flat = fieldOf(40, () => 50);
  const g = tierGrid(flat, spec(), 2);
  assert.equal(g.tiers.length, 80 * 80);
  assert.ok(g.tiers.every((t) => t === 0));
  const a = tierGrid(plateau(), spec(), 3);
  const b = tierGrid(plateau(), spec(), 3);
  assert.deepEqual(a.tiers, b.tiers);
});

test("holes and islands survive: a ring ridge keeps its low centre, a lake stays water", () => {
  const n = 60;
  const ring = fieldOf(n, (x, y) => {
    const r = Math.hypot(x - 30, y - 30);
    if (r < 4) return NaN; // a lake in the crater
    return r > 10 && r < 18 ? 450 : 60;
  });
  const g = tierGrid(ring, spec(), 2);
  const at = (x: number, y: number) => g.tiers[Math.floor(y * 2) * n * 2 + Math.floor(x * 2)];
  assert.equal(at(30, 30), WATER);
  assert.equal(at(30 + 7, 30), 0); // inside the ring, low
  assert.equal(at(30 + 14, 30), 4); // the ring
  assert.equal(at(30 + 25, 30), 0); // outside
});

test("defaultSpec: fixed robust domain over the rect, six tiers, step from the frame", () => {
  const f = fieldOf(50, (x) => x * 10);
  const s = defaultSpec(f, { x: 0, y: 0, w: 50, h: 50 }, 284);
  assert.ok(s.lo >= 0 && s.lo < 20);
  assert.ok(s.hi > 470 && s.hi <= 500);
  assert.equal(s.thresholds.length, 5);
  assert.ok(Math.abs(s.step - STEP_OF_FRAME * 284) < 1e-9);
});

function tiers(f: Field, sub = 1): TierGrid {
  return tierGrid(f, spec(), sub);
}
const shadowRow = (sh: Float32Array, n: number, y: number) => Array.from({ length: n }, (_, x) => sh[y * n + x]);

test("cast shadow: east sun shades the west side, west sun the east; a shelf never shades itself", () => {
  const g = tiers(plateau());
  const east = shadowRow(castShadow(g, 2, sunAt(90, 30)), 60, 30);
  const west = shadowRow(castShadow(g, 2, sunAt(270, 30)), 60, 30);
  assert.ok(east[18] > 0.9 && east[42] === 0, `east sun: ${east[18]} / ${east[42]}`);
  assert.ok(west[42] > 0.9 && west[18] === 0, `west sun: ${west[42]} / ${west[18]}`);
  for (let x = 20; x < 40; x++) assert.equal(east[x], 0, "plateau top unshaded");
  assert.ok(castShadow(g, 2, null).every((v) => v === 0));
  assert.ok(castShadow(g, 2, { ...sunAt(90, 30), strength: 0.5 }).every((v) => v <= 0.5 + 1e-6));
});

test("cast shadow length shortens as the real sun climbs (≈ rise / tan altitude)", () => {
  const g = tiers(plateau());
  const len = (alt: number) => shadowRow(castShadow(g, 2, sunAt(90, alt)), 60, 30).slice(0, 20).filter((v) => v > 0.5).length;
  const low = len(40), high = len(65);
  assert.ok(low > high, `${low} > ${high}`);
  assert.ok(Math.abs(low - 6 / Math.tan((40 * Math.PI) / 180)) <= 2, `low ${low}`);
  assert.ok(Math.abs(high - 6 / Math.tan((65 * Math.PI) / 180)) <= 2, `high ${high}`);
});

test("near the horizon the shadow reach is held to the approved reference's (≈ 4.5 steps)", () => {
  const g = tiers(plateau());
  const row = shadowRow(castShadow(g, 2, sunAt(90, 3)), 60, 30);
  const reach = row.slice(0, 20).filter((v) => v > 0.05).length;
  assert.ok(reach >= 7 && reach <= 10, `reach ${reach} cells for a 2-unit step`);
});

test("cast shadow crosses onto lower shelves (it lands on a flat tier-1 terrace below a tier-4 block)", () => {
  const f = fieldOf(60, (x, y) => (x >= 30 && x < 40 && y >= 20 && y < 40 ? 450 : x >= 15 && y >= 15 && y < 45 ? 150 : 30));
  const sh = shadowRow(castShadow(tiers(f), 2, sunAt(90, 35)), 60, 30);
  assert.ok(sh[27] > 0.9, "on the tier-1 terrace");
  assert.ok(sh[23] > 0.9 && sh[16] === 0, "reaching across it, as far as the geometry allows");
});

function render(f: Field, light: Light | null, o: { tilt?: number; scale?: number } = {}) {
  const s = spec();
  const g = tierGrid(f, s, 2);
  const shadow = light ? { sub: 2, data: castShadow(g, s.step, light) } : undefined;
  return renderTerraces(f, s, { scale: o.scale ?? 4, view: { x: 0, y: 0, w: f.cols, h: f.rows }, yc: f.rows / 2, tilt: o.tilt, light, shadow, grade: GRADE });
}
const px = (img: { rgba: Uint8ClampedArray; w: number }, X: number, Y: number) => {
  const i = (Math.round(Y) * img.w + Math.round(X)) * 4;
  return [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]];
};
/** Pixel of a ground point (grid units) at shelf height z, in the image. */
function at(img: ReturnType<typeof render>, x: number, y: number, z: number, tilt = TILT_DEG, yc = 30, scale = 4) {
  const t = (tilt * Math.PI) / 180;
  const Y = yc + (y - yc) * Math.cos(t) - z * Math.sin(t);
  return [(x - img.place.x) * scale, (Y - img.place.y) * scale] as const;
}

test("a level shelf with no occluder prints its pigment (grain only)", () => {
  const img = render(fieldOf(40, () => 250), sunAt(135, 40));
  const c = px(img, ...at(img, 20, 20, 2 * 4, TILT_DEG, 20));
  PIG[2].forEach((v, ch) => assert.ok(Math.abs(c[ch] - v) <= 4, `${c} vs ${PIG[2]}`));
});

test("plan view (tilt 0) is the tier map: no walls, placement = view", () => {
  const img = render(plateau(), null, { tilt: 0 });
  assert.deepEqual(img.place, { x: 0, y: 0, w: 60, h: 60 });
  assert.equal(img.w, 240);
  const c = px(img, 30 * 4, 30 * 4);
  PIG[3].forEach((v, ch) => assert.ok(Math.abs(c[ch] - v) <= 4));
});

test("camera: 25° orthographic; the riser is a vertical wall of rise·sin(25°), darker than its top even at noon", () => {
  const img = render(plateau(), sunAt(180, 89));
  assert.equal(img.place.x, 0);
  assert.equal(img.place.w, 60);
  const z = 3 * 4;
  const [X, top] = at(img, 30, 40, z);
  const [, foot] = at(img, 30, 40, 0);
  assert.ok(Math.abs(foot - top - z * Math.sin((TILT_DEG * Math.PI) / 180) * 4) < 0.5);
  // The fixture's 50 → 350 m jump between two cells crosses the three tier levels at slightly
  // different rows, so the full rise is three stacked plates, each cut in its own pigment (as
  // in the reference). Sample the top plate's riser (tier 3), half a step below the lip.
  const wall = px(img, X, top + 0.5 * 4 * Math.sin((TILT_DEG * Math.PI) / 180) * 4);
  const shelf = px(img, ...at(img, 30, 30, z));
  const below = px(img, X, foot + 3);
  assert.ok(lum(...(wall as [number, number, number])) < lum(...PIG[3]) - 10, `wall ${wall}`);
  PIG[3].forEach((v, ch) => assert.ok(Math.abs(shelf[ch] - v) <= 4, `shelf ${shelf}`));
  PIG[0].forEach((v, ch) => assert.ok(Math.abs(below[ch] - v) <= 30, `ground in front ${below}`));
});

test("light never bleaches: no land pixel brighter than its brightest pigment, at noon or summer-solstice height", () => {
  const maxPig = Math.max(...PIG.map((c) => lum(...c)));
  for (const alt of [60, 79, 89]) {
    const img = render(plateau(), sunAt(180, alt));
    const paper = lum(...GRADE.paper);
    for (let i = 0; i < img.rgba.length; i += 4) {
      const l = lum(img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]);
      assert.ok(l <= paper + 4, "nothing brighter than paper");
      if (Math.abs(l - paper) > 4) assert.ok(l <= maxPig + 4, `pixel ${i / 4} lum ${l.toFixed(1)} at ${alt}°`);
    }
  }
});

test("east vs west sun moves the shadow across the frame; rendering is deterministic", () => {
  const e1 = render(plateau(), sunAt(90, 25));
  const e2 = render(plateau(), sunAt(90, 25));
  assert.deepEqual(e1.rgba, e2.rgba);
  const w = render(plateau(), sunAt(270, 25));
  const westGround = (img: typeof e1) => lum(...(px(img, ...at(img, 16, 30, 0)) as [number, number, number]));
  const eastGround = (img: typeof e1) => lum(...(px(img, ...at(img, 44, 30, 0)) as [number, number, number]));
  assert.ok(westGround(e1) < westGround(w) - 15, "east sun shades the west foot");
  assert.ok(eastGround(w) < eastGround(e1) - 15, "west sun shades the east foot");
});

const sky = (sunAlt: number, moonAlt: number, fraction: number, night: number): Sky =>
  ({ at: new Date(0), sun: { azimuth: 180, altitude: sunAlt }, moon: { azimuth: 120, altitude: moonAlt, fraction }, night }) as unknown as Sky;

test("light: sun by day, the real moon by night, nothing invented", () => {
  assert.deepEqual(skyLight(null), { light: null, night: 0 });
  const noon = skyLight(sky(60, -20, 0.5, 0));
  assert.equal(noon.light?.azimuth, 180);
  assert.equal(noon.light?.altitude, 60);
  assert.equal(noon.light?.strength, 1);
  assert.equal(noon.night, 0);
  const full = skyLight(sky(-30, 40, 1, 1));
  assert.equal(full.light?.azimuth, 120);
  assert.ok((full.light?.strength ?? 0) > 0.5);
  assert.equal(full.night, 1);
  const crescent = skyLight(sky(-30, 40, 0.1, 1));
  assert.ok((crescent.light?.strength ?? 0) <= 0.15);
  assert.equal(skyLight(sky(-30, -10, 1, 1)).light, null, "moon down: no light");
});

test("light: no jump at sunset; moon shadows fade in through civil twilight", () => {
  const justSet = skyLight(sky(-0.1, 45, 0.7, 0.001)).light;
  assert.ok((justSet?.strength ?? 0) < 0.01, `just after sunset ${justSet?.strength}`);
  const mid = skyLight(sky(-3, 45, 0.7, 0.5)).light?.strength ?? 0;
  const dark = skyLight(sky(-8, 45, 0.7, 1)).light?.strength ?? 0;
  assert.ok(mid > 0.2 && mid < dark, `${mid} < ${dark}`);
});

test("shadow penumbra: a bounded width on the ground, alike at a low and a high sun and on the sides", () => {
  // A one-step shelf (x, y ∈ [70, 90)) 8 units tall, so its shadow ends by clearance, not by the
  // reach cap, at both altitudes: ≈ 30 units long at 15°, ≈ 4.6 at 60°.
  const n = 100, W = n * 2;
  const g = tierGrid(fieldOf(n, (x, y) => (x >= 70 && x < 90 && y >= 30 && y < 70 ? 150 : 50)), spec(), 2);
  /** Ground (grid units) over which the shade falls from > 0.9 to < 0.1 along a run of samples. */
  const width = (vals: number[]) => {
    const a = vals.findIndex((v) => v < 0.9);
    const b = vals.findIndex((v) => v < 0.1);
    assert.ok(a > 0 && b >= a, `profile ${vals.map((v) => v.toFixed(2)).join(" ")}`);
    return (b - a) * 0.5;
  };
  const end = (alt: number) => {
    const sh = castShadow(g, 8, sunAt(90, alt)); // falls west of x = 70, along y = 50
    return width(Array.from({ length: 139 }, (_, k) => sh[100 * W + 139 - k]));
  };
  const low = end(15), high = end(60);
  assert.ok(low <= 1.5 && high <= 1.5, `end penumbra ${low} (15°) / ${high} (60°) grid units`);
  assert.ok(Math.abs(low - high) <= 0.5, `alike: ${low} vs ${high}`);
  const sh = castShadow(g, 8, sunAt(90, 30)); // side: across y = 30 at x = 66
  const side = width(Array.from({ length: 30 }, (_, k) => sh[(75 - k) * W + 132]));
  assert.ok(side <= 1.5, `side penumbra ${side}`);
});
